import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { ingestBatchArtifacts, parseDevlabArtifactsDir } from "../lib/devlabingest.ts";
import type { DevlabRunRecord } from "../lib/devlab.ts";
import { loadConfig } from "../lib/config.ts";
import { writeFleetConfig } from "./helpers.ts";

test("devlab-push-candidate.py recursively copies nested program/ dirs (Qwen3.8) and catches undefined @g_ kernel symbols", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-push-nested-"));
  const root = path.resolve(import.meta.dirname, "..");
  const script = path.join(root, "scripts", "devlab-push-candidate.py");
  try {
    const pkg = path.join(dir, "pkg_qwen");
    fs.mkdirSync(path.join(pkg, "program", "dispatch"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "program", "kernel"), { recursive: true });
    fs.mkdirSync(path.join(pkg, "program", "shared"), { recursive: true });
    fs.writeFileSync(path.join(pkg, "program", "llm.loom"), "func.def @main() { dispatch @g_good_kern() }");
    fs.writeFileSync(path.join(pkg, "program", "kernel", "k1.loom"), "kernel.def @g_good_kern() {}");
    fs.writeFileSync(path.join(pkg, "program", "dispatch", "d1.loom"), "func.def @d1() {}");
    fs.writeFileSync(path.join(pkg, "program", "shared", "s1.loom"), "func.def @s1() {}");
    fs.writeFileSync(path.join(pkg, "model.json"), "{}");

    const out = JSON.parse(execFileSync("python3", [
      script, "push", "--dry-run", "--pkg", pkg,
      "--repo", "example-user/qwen38-loom-candidates", "--branch", "exp-nested-test",
      "--baseline-repo", "loom-fun/unsloth-Qwen3.8-Flash-Next-loom",
    ], { encoding: "utf8" }));
    assert.equal(out.dry_run, true);
    assert.ok(out.programs_sha256.length === 64);

    // Undefined @g_ symbol (ctrl-fuse-qkv failure mode) MUST be refused before push!
    fs.writeFileSync(path.join(pkg, "program", "llm.loom"), "func.def @main() { dispatch @g_ink_ctrl_apply_norm_f16_pre() }");
    assert.throws(() => execFileSync("python3", [
      script, "push", "--dry-run", "--pkg", pkg,
      "--repo", "example-user/inkling2-loom-candidates", "--branch", "exp-bad-sym",
    ], { stdio: "pipe" }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("devlabingest parses decode + prefill (pf1k..pf32k) + c4, writes experiments.jsonl kind=screen, queues PASS_TO_RIG3, and fails closed on empty artifacts", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-ingest-"));
  try {
    const emptyDir = path.join(dir, "empty");
    fs.mkdirSync(emptyDir);
    const runRec: DevlabRunRecord = {
      batchId: "b-test", workspace: "inkling2", prNumber: 1899, prBranch: "exp/loom-distro-b-test",
      runId: 99999, author: "example-user", priority: "perf", jobKind: "timed-ab", status: "completed",
      jobCount: 2, createdAt: "2026-12-03T03:00:00Z",
      trials: [
        { trial: "s10_win", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-s10" },
        { trial: "s11_err", candidateRepo: "example-user/inkling2-loom-candidates", candidateBranch: "exp-s11" },
      ],
    };

    // Fail-closed on empty artifact dir (blocks premature PR close!)
    const emptyRes = ingestBatchArtifacts({
      runRec, artDir: emptyDir, experimentsJsonlPath: path.join(dir, "experiments.jsonl"),
    });
    assert.equal(emptyRes.ok, false);
    assert.equal(emptyRes.parsedJobs, 0);

    // Populate real artifact structure (job 1 = prefill winner in perf_*.jsonl; job 2 = staging ERROR)
    const artDir = path.join(dir, "arts");
    const j1 = path.join(artDir, "devlab-sab-screen-s10_win");
    const j2 = path.join(artDir, "devlab-sab-screen-s11_err");
    fs.mkdirSync(j1, { recursive: true });
    fs.mkdirSync(j2, { recursive: true });
    fs.writeFileSync(path.join(j1, "summary.json"), JSON.stringify({
      job: "sab-screen-s10_win", runner: "X2-LA03-S01-D07",
      results: { "perf:fun:1": "ok", "perf:staging:1": "ok", "c4:funnd": "funnd c4 median 107.0", "c4:stagingnd": "stagingnd c4 median 107.2" },
    }));
    fs.writeFileSync(path.join(j1, "perf_fun.jsonl"), [
      JSON.stringify({ decode_tps: 70.0, prefill: [{ prompt_tokens: 2450, prefill_tps: 2300.0 }], prefill_long: [{ prompt_tokens: 37000, prefill_tps: 2200.0 }] }),
      JSON.stringify({ decode_tps: 70.2, prefill: [{ prompt_tokens: 2450, prefill_tps: 2310.0 }], prefill_long: [{ prompt_tokens: 37000, prefill_tps: 2210.0 }] }),
    ].join("\n") + "\n");
    fs.writeFileSync(path.join(j1, "perf_staging.jsonl"), [
      JSON.stringify({ decode_tps: 70.3, prefill: [{ prompt_tokens: 2450, prefill_tps: 2305.0 }], prefill_long: [{ prompt_tokens: 37000, prefill_tps: 2320.0 }] }),
      JSON.stringify({ decode_tps: 70.4, prefill: [{ prompt_tokens: 2450, prefill_tps: 2315.0 }], prefill_long: [{ prompt_tokens: 37000, prefill_tps: 2330.0 }] }),
    ].join("\n") + "\n");

    fs.writeFileSync(path.join(j2, "summary.json"), JSON.stringify({
      job: "sab-screen-s11_err", runner: "X2-LA03-S04-D05",
      results: { "perf:fun:1": "ok", "perf:staging:1": "ERROR" },
    }));
    fs.writeFileSync(path.join(j2, "serve_staging.out"), "error: undefined symbol @g_ink_ctrl_apply_norm_f16_pre\n");

    const sqPath = path.join(dir, "screen_queue.json");
    fs.writeFileSync(sqPath, JSON.stringify({
      candidates: [{ name: "s10_win", pkg_dir: "/tmp/pkg_s10", focus: "longprefill", source: "own" }],
    }));
    const expPath = path.join(dir, "experiments.jsonl");
    const cfPath = path.join(dir, "rig3_confirm_queue.jsonl");

    const parsed = parseDevlabArtifactsDir(artDir);
    assert.equal(parsed.length, 2);
    const v1 = parsed.find((x) => x.trialHint === "s10_win")!;
    assert.equal(v1.decision, "PASS_TO_RIG3");
    assert.ok(v1.metrics.pf32k.deltaPct > 5.0);
    const v2 = parsed.find((x) => x.trialHint === "s11_err")!;
    assert.equal(v2.decision, "INFRA_ERROR");
    assert.match(v2.reason, /g_ink_ctrl_apply_norm_f16_pre/);

    const ing = ingestBatchArtifacts({
      runRec, artDir, experimentsJsonlPath: expPath, screenQueuePath: sqPath, confirmQueuePath: cfPath,
    });
    assert.equal(ing.ok, true);
    assert.equal(ing.passers.length, 1);
    const expRows = fs.readFileSync(expPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(expRows.length, 2);
    assert.equal(expRows[0].kind, "screen");
    assert.equal(expRows[0].source, "own");
    const cfRows = fs.readFileSync(cfPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(cfRows.length, 1);
    assert.equal(cfRows[0].name, "s10_win");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("screen rule: uses 1.5x observed max|A/A| bands + between-job A/A CI inflation (rejects forktrim decode_2k +3.38% noise, matching rig3)", async () => {
  const { evaluateDevlabPerfScreen } = await import("../lib/devlab.ts");
  // b2-prefix-forktrim: decode_2k +3.38% is INSIDE real A/A 1.5x band (+-5.4%) & inflated CI straddles 0 -> REJECT!
  const b2 = evaluateDevlabPerfScreen({
    decode: { deltaPct: 0.43, ciLowPct: -0.18, ciHighPct: 1.45 },
    decode_2k: { deltaPct: 3.38, ciLowPct: 1.28, ciHighPct: 3.54 },
    decode_32k: { deltaPct: 4.75, ciLowPct: -1.12, ciHighPct: 5.41 },
    pf1k: { deltaPct: 1.21, ciLowPct: 0.02, ciHighPct: 2.11 },
    c4: { deltaPct: -1.15, ciLowPct: -1.15, ciHighPct: -1.15 },
  });
  assert.equal(b2.decision, "REJECT");

  // Real 8-runner aa_calibration.json loading on every evaluateDevlabPerfScreen() call:
  // decode_32k +5.17% is INSIDE calibrated +-7.81% band -> forktrim MUST be REJECT!
  const calDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-aacal-"));
  const calPath = path.join(calDir, "aa_calibration.json");
  fs.writeFileSync(calPath, JSON.stringify({
    metrics: { decode_32k: { maxAbsDeltaPct: 5.21, band15xPct: 7.81 }, decode_2k: { maxAbsDeltaPct: 6.33, band15xPct: 9.5 } },
    recommendedBandsPct: { decode_32k: 7.81, decode_2k: 9.5 },
  }));
  const ftCal = evaluateDevlabPerfScreen({
    decode_2k: { deltaPct: 3.46, ciLowPct: 1.43, ciHighPct: 6.30 },
    decode_32k: { deltaPct: 5.17, ciLowPct: 4.93, ciHighPct: 5.41 },
  }, { calibrationPath: calPath });
  assert.equal(ftCal.decision, "REJECT");
  fs.rmSync(calDir, { recursive: true, force: true });

  // Noisy regression whose CI straddles 0 (ciHighPct >= 0) MUST NOT reject!
  const noisyDrop = evaluateDevlabPerfScreen({
    pf32k: { deltaPct: 2.0, ciLowPct: 1.4, ciHighPct: 2.6 },
    decode_32k: { deltaPct: -2.5, ciLowPct: -5.0, ciHighPct: 0.3 },
  });
  assert.equal(noisyDrop.decision, "PASS_TO_RIG3");

  // Real regression beyond band with CI strictly clear below 0 + >=2% win CI>0 -> TRADE (rebuild for Neon)!
  const tradeDrop = evaluateDevlabPerfScreen({
    pf32k: { deltaPct: 2.2, ciLowPct: 1.4, ciHighPct: 2.8 },
    decode_32k: { deltaPct: -6.1, ciLowPct: -7.2, ciHighPct: -4.8 },
  });
  assert.equal(tradeDrop.decision, "TRADE");

  // Real regression beyond band with NO >=2% CI>0 win -> REJECT!
  const realDrop = evaluateDevlabPerfScreen({
    pf32k: { deltaPct: 1.4, ciLowPct: 0.4, ciHighPct: 2.2 },
    decode_32k: { deltaPct: -6.1, ciLowPct: -7.2, ciHighPct: -4.8 },
  });
  assert.equal(realDrop.decision, "REJECT");
});

test("lane isolation: a lane with its own stateDir and handoff gets its verdicts there and a line per job, never the ingesting workspace's", async () => {
  const { resolveLaneStateDir } = await import("../lib/devlabingest.ts");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-lane-iso-"));
  try {
    writeFleetConfig(dir);
    const { lanes, devices } = loadConfig(dir).devlab;
    const homeDir = path.join(dir, "alpha", ".loom-distro");
    const betaDir = path.join(dir, "beta", ".loom-distro");
    const handoffMd = path.join(dir, "handoff-beta.md");
    assert.equal(resolveLaneStateDir("beta", homeDir, lanes), betaDir);
    assert.equal(resolveLaneStateDir("alpha", homeDir, lanes), homeDir);
    assert.equal(resolveLaneStateDir("beta", homeDir), homeDir, "no lanes configured: the ingesting workspace's own");

    const artDir = path.join(betaDir, "devlab", "artifacts", "auto-beta-p1-1822");
    const jdir = path.join(artDir, "devlab-sab-beta-base-profile");
    fs.mkdirSync(path.join(jdir, "gates_staging"), { recursive: true });
    fs.writeFileSync(path.join(jdir, "summary.json"), JSON.stringify({
      job: "sab-beta-base-profile", runner: "X2-LA03-S01-D02",
      results: { "func:staging": "PASS", "gates:staging:full": "PASS" },
    }));
    fs.writeFileSync(path.join(jdir, "gates_staging", "gates.json"), JSON.stringify({ verdict: "PASS", seconds: 420 }));

    const runRec: DevlabRunRecord = {
      batchId: "auto-beta-p1-1822", workspace: "beta", prNumber: 1822, prBranch: "exp/loom-distro-auto-beta-p1-1822",
      runId: 47023190617, author: "example-user", priority: "perf", jobKind: "timing-free", status: "completed",
      jobCount: 1, createdAt: "2026-12-03T03:00:00Z",
      trials: [{ trial: "base-profile", candidateRepo: "example-org/beta-model-loom", candidateBranch: "93d2bc98bcb2d770c241d26bbed4f7a355b8af38" }],
    };
    const ing = ingestBatchArtifacts({
      runRec, artDir,
      experimentsJsonlPath: path.join(betaDir, "experiments.jsonl"),
      lanes, devices,
    });
    assert.equal(ing.ok, true);
    assert.equal(ing.verdicts[0].trialHint, "base-profile");
    assert.equal(fs.existsSync(path.join(homeDir, "experiments.jsonl")), false);
    assert.match(fs.readFileSync(path.join(betaDir, "experiments.jsonl"), "utf8"), /"lane":"beta"/);
    assert.match(fs.readFileSync(handoffMd, "utf8"), /PR#1822 \| run=47023190617 \| job=sab-beta-base-profile \| verdict=GATES_PASS/);

    // gamma lane isolation + model_not_found in gates_staging.out MUST classify as INFRA_ERROR (not model GATES_FAIL)!
    const gDir = path.join(dir, "gamma", ".loom-distro");
    const gMd = path.join(dir, "handoff-gamma.md");
    assert.equal(resolveLaneStateDir("gamma", homeDir, lanes), gDir);
    const gArt = path.join(gDir, "devlab", "artifacts", "auto-gamma-p0-1942");
    const gJdir = path.join(gArt, "devlab-sab-gamma-q4-dev3-gates-r2");
    fs.mkdirSync(path.join(gJdir, "gates_staging"), { recursive: true });
    fs.writeFileSync(path.join(gJdir, "summary.json"), JSON.stringify({
      job: "sab-gamma-q4-dev3-gates-r2", runner: "X2-LA03-S01-D06",
      results: { "gates:staging:full": "GATES FAIL level=full 135s" },
    }));
    fs.writeFileSync(path.join(gJdir, "gates_staging", "gates.json"), JSON.stringify({ verdict: "FAIL", seconds: 135 }));
    fs.writeFileSync(path.join(gJdir, "gates_staging.out"), `LOOM ERROR {'message': "model 'example-user-gamma-model-loom' was not found", 'code': 'model_not_found', 'type': 'loom_route_error'}\n`);
    const gRun: DevlabRunRecord = {
      batchId: "auto-gamma-p0-1942", workspace: "gamma", prNumber: 1942, prBranch: "exp/loom-distro-auto-gamma-p0-1942",
      runId: 47262865427, author: "example-user", priority: "critical", jobKind: "timing-free", status: "completed",
      jobCount: 1, createdAt: "2026-12-04T03:56:00Z",
      trials: [{ trial: "q4-dev3-gates-r2", candidateRepo: "example-user/gamma-model-loom", candidateBranch: "eac1d0ba83a59e61de5c44d0a85e820083713700" }],
    };
    const gIng = ingestBatchArtifacts({
      runRec: gRun, artDir: gArt,
      experimentsJsonlPath: path.join(gDir, "experiments.jsonl"),
      lanes, devices,
    });
    assert.equal(gIng.ok, true);
    assert.equal(gIng.verdicts[0].decision, "INFRA_ERROR");
    assert.match(fs.readFileSync(gMd, "utf8"), /PR#1942 \| run=47262865427 \| job=sab-gamma-q4-dev3-gates-r2 \| verdict=INFRA_ERROR/);

    // Profile job with `profile:staging: "3 tables"` (PR #1963 format!) MUST parse dec/pf2k/pf8k as PROFILE_OK; the
    // non-default device after the lane prefix is not part of the trial.
    const profArt = path.join(gDir, "devlab", "artifacts", "auto-gamma-dgpu-p1-1963");
    const profJdir = path.join(profArt, "devlab-sab-gamma-dgpu-dgpu-optw5-prof");
    fs.mkdirSync(profJdir, { recursive: true });
    fs.writeFileSync(path.join(profJdir, "summary.json"), JSON.stringify({
      job: "sab-gamma-dgpu-dgpu-optw5-prof", runner: "ephemeral-devlab-sm-01-02-dgpus-3",
      results: { "profile:staging": "3 tables" },
    }));
    fs.writeFileSync(path.join(profJdir, "profile_staging_dec.json"), JSON.stringify({ scenario: "dec", busy_ms: 2759.7, kernels: [{ kernel: "flash_next_project_qkv", ms: 279.44 }] }));
    fs.writeFileSync(path.join(profJdir, "profile_staging_pf2k.json"), JSON.stringify({ scenario: "pf2k", busy_ms: 1420.5, kernels: [{ kernel: "g_gemm_q4", ms: 410.2 }] }));
    fs.writeFileSync(path.join(profJdir, "profile_staging_pf8k.json"), JSON.stringify({ scenario: "pf8k", busy_ms: 5610.1, kernels: [{ kernel: "g_gemm_q4", ms: 1605.0 }] }));
    const profRun: DevlabRunRecord = {
      batchId: "auto-gamma-dgpu-p1-1963", workspace: "gamma", prNumber: 1963, prBranch: "exp/loom-distro-auto-gamma-dgpu-p1-1963",
      runId: 47274745736, author: "example-user", priority: "perf", jobKind: "timing-free", status: "completed",
      jobCount: 1, createdAt: "2026-12-04T05:40:00Z",
      trials: [{ trial: "dgpu-optw5-prof", candidateRepo: "example-user/alpha-loom-candidates", candidateBranch: "2fa6fb2fd92a520fcb99691ffd6522fa48bd37e5" }],
    };
    const profIng = ingestBatchArtifacts({
      runRec: profRun, artDir: profArt,
      experimentsJsonlPath: path.join(gDir, "experiments.jsonl"),
      lanes, devices,
    });
    assert.equal(profIng.ok, true);
    assert.equal(profIng.verdicts[0].decision, "PROFILE_OK");
    assert.equal(profIng.verdicts[0].trialHint, "dgpu-optw5-prof");
    assert.equal(Object.keys(profIng.verdicts[0].profileScenarios || {}).length, 3);
    assert.match(profIng.verdicts[0].reason, /ok=3\/3.*dec:2759\.7ms.*pf2k:1420\.5ms.*pf8k:5610\.1ms/);
    assert.match(fs.readFileSync(gMd, "utf8"), /PR#1963 \| run=47274745736 \| job=sab-gamma-dgpu-dgpu-optw5-prof \| verdict=PROFILE_OK/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
