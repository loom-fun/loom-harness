// End-to-end tests for:
//   (1) Fix 1: lib/trial.ts guard regression after primary win -> verdict "rework" (K=3 rebuild, NOT closed door)
//   (2) Tightened Fix 3 (shared kernel): pos>=N branch inside a kernel that short contexts also dispatch MUST NOT skip
//       the short guard even when minContextPos + exact are declared; short regression routes to "rework" via Fix 1
//   (3) Tightened Fix 3 (separate kernel): separate pos>=N kernel with byte-identical compiled code objects & IR for
//       every kernel the short guard dispatches safely skips the short guard
//   (4) verifyDispatchedKernelsIdentical catches compiled code-object hash mismatch even if IR matches
//   (5) focus: "conc" un-ignores c4_tps/c8_tps via focusMeasureCfg while focusGuards guards short decode/prefill
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/rework-trial.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readClosedDoors } from "../lib/closeddoors.ts";
import { resolveConfig, type LoomConfig } from "../lib/config.ts";
import { rankCandidates } from "../lib/creativity.ts";
import { defaultRunner, type Runner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { verifyDispatchedKernelsIdentical } from "../lib/kernelscope.ts";
import { Ledger } from "../lib/ledger.ts";
import { focusMeasureCfg } from "../lib/measure.ts";
import { openReworkItems } from "../lib/rework.ts";
import { focusGuards, loomTry, type TrialDeps } from "../lib/trial.ts";

const quiet: Probe = {
  procs: async () => [],
  busy: () => [2],
  tempC: () => 50,
  exists: () => false,
  memAvailableBytes: () => 90 * 2 ** 30,
};

function initWorkspace(tmp: string): string {
  const ws = path.join(tmp, "ws");
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, "kernel.loom"), "v1\n");
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "t@t"], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "t"], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["add", "."], { cwd: ws, stdio: "ignore" });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: ws, stdio: "ignore" });
  return ws;
}

function makeDeps(
  ws: string,
  cfg: LoomConfig,
  cmdMetrics: (cmd: string) => Record<string, number>,
  ranGuards: string[],
  onBuild?: (pkgDir: string, seq: number) => void,
  profileKernels: string[] = ["shared_short_attn"],
): TrialDeps {
  let buildSeq = 0;
  const run: Runner = async (file, args) => {
    const full = `${file} ${args.join(" ")}`;
    if (full.includes("BUILD_CMD")) {
      const m = full.match(/PKG=([^\s'"]+)/);
      if (m) {
        fs.mkdirSync(m[1], { recursive: true });
        const seq = ++buildSeq;
        if (onBuild) {
          onBuild(m[1], seq);
        } else {
          fs.writeFileSync(path.join(m[1], "model.json"), JSON.stringify({ build: seq }));
        }
      }
      return { code: 0, stdout: "built\n", stderr: "", timedOut: false, seconds: 0.01 };
    }
    if (full.includes("PROFILE_CMD")) {
      const lines = profileKernels.map((name) => `dispatch ${name} count=10 total=5.0 ms`);
      lines.push("dispatch_function_total=10.0 ms", "dropped_records=0");
      return { code: 0, stdout: lines.join("\n") + "\n", stderr: "", timedOut: false, seconds: 0.01 };
    }
    if (full.includes("GUARD_")) {
      const g = full.match(/GUARD_([A-Z0-9_]+)/)?.[1] ?? "unknown";
      ranGuards.push(g);
    }
    const metrics = cmdMetrics(full);
    return { code: 0, stdout: JSON.stringify(metrics) + "\n", stderr: "", timedOut: false, seconds: 0.01 };
  };
  return {
    cfg,
    run,
    ledger: new Ledger(path.join(cfg.stateDir, "ledger.jsonl")),
    git: new Git(defaultRunner, ws),
    probe: quiet,
    sleep: async () => {},
  };
}

test("Fix 1: resolved primary win + guard regression -> status 'rework' (opens rework item, NOT closed door, surfaced in ranker)", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-rework-trial-"));
  try {
    const ws = initWorkspace(tmp);
    const cfg = resolveConfig(
      {
        noiseFloorPct: 1.0,
        commands: {
          build: "BUILD_CMD PKG={pkg}",
          perf: "PERF_PRIMARY PKG={pkg}",
          perfFocus: { long: "PERF_LONG PKG={pkg}" },
          gate: "GATE PKG={pkg}",
        },
        measure: {
          primary: ["dec_tps"],
          focusPrimary: { long: ["dec32k_tps"] },
          higherIsBetter: ["dec_tps", "dec32k_tps", "c4_tps"],
          minPairs: 3,
          maxPairs: 3,
          warm: false,
          guards: [{ name: "c4", command: "GUARD_C4 PKG={pkg}", marginPct: 2.0, pairs: 3, metrics: ["c4_tps"] }],
        },
        rules: { loopLimit: 0 },
      },
      { cwd: ws },
    );

    const ranGuards: string[] = [];
    let champPkg = "";
    const deps = makeDeps(
      ws,
      cfg,
      (cmd) => {
        const isChamp = Boolean(champPkg && cmd.includes(champPkg));
        if (cmd.includes("PERF_LONG")) return { dec32k_tps: isChamp ? 45.0 : 52.0 };
        if (cmd.includes("PERF_PRIMARY")) return { dec_tps: 60.0 };
        if (cmd.includes("GUARD_C4")) return { c4_tps: isChamp ? 112.0 : 104.0 };
        if (cmd.includes("GATE")) return { ok: 1 };
        return { dec_tps: 60.0 };
      },
      ranGuards,
    );

    const base = await loomTry(deps, { lever: "baseline", exact: true, hypothesis: "baseline" });
    assert.equal(base.status, "baseline");
    champPkg = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8")).champion.pkg;

    fs.writeFileSync(path.join(ws, "kernel.loom"), "v2_dflash2\n");
    const res = await loomTry(deps, {
      lever: "dflash2-depth4",
      focus: "long",
      exact: true,
      hypothesis: "increase draft depth on long context",
      mechanism: "reduces long-context step count",
      kernels: ["draft_step"],
    });
    assert.equal(res.status, "rework", `expected rework, got ${res.status}: ${res.summary}`);
    assert.match(res.summary, /Rework \(not a closed door; K=3 rebuild budget\)/);
    assert.match(res.summary, /focus=long/);
    assert.match(res.summary, /c4/);

    const open = openReworkItems(cfg.stateDir);
    assert.equal(open.length, 1);
    assert.equal(open[0].title, "dflash2-depth4");
    assert.equal(open[0].maxAttempts, 3);
    assert.match(open[0].suggestion, /focus=long/);
    assert.match(open[0].suggestion, /c4/);
    assert.equal(readClosedDoors(cfg).length, 0, "rework must NOT close the door");
    const variants = deps.ledger.query({ kind: "variant" });
    assert.ok(variants.at(-1)?.verdict?.startsWith("rework:"), `verdict was ${variants.at(-1)?.verdict}`);

    const ranked = rankCandidates(cfg.stateDir, deps.ledger, cfg);
    assert.ok(ranked.some((r) => r.kind === "rework"), "rankCandidates must surface the rework item");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Tightened Fix 3 (shared kernel): pos>=N branch inside a shared short kernel MUST NOT skip short guard -> short regression becomes rework via Fix 1", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-shared-kernel-"));
  try {
    const ws = initWorkspace(tmp);
    const cfg = resolveConfig(
      {
        noiseFloorPct: 1.0,
        commands: {
          build: "BUILD_CMD PKG={pkg}",
          perf: "PERF_PRIMARY PKG={pkg}",
          perfFocus: { long: "PERF_LONG PKG={pkg}" },
          profile: "PROFILE_CMD PKG={pkg} SC={scenario}",
          gate: "GATE PKG={pkg}",
        },
        measure: {
          primary: ["dec_tps"],
          focusPrimary: { long: ["dec512k_proxy_tps"] },
          higherIsBetter: ["dec_tps", "dec512k_proxy_tps"],
          minPairs: 3,
          maxPairs: 3,
          warm: false,
          guards: [
            { name: "short-tripwire", command: "GUARD_SHORT PKG={pkg}", profileScenario: "dec", marginPct: 2.0, pairs: 3, metrics: ["dec_tps"], maxContextPos: 4096 },
          ],
        },
        rules: { loopLimit: 0 },
      },
      { cwd: ws },
    );

    const ranGuards: string[] = [];
    let champPkg = "";
    // Build 1 (champ): @shared_short_attn baseline
    // Build 2 (cand): adds `if (pos >= 65536)` branch INSIDE @shared_short_attn (extra VGPRs -> regresses short decode!)
    const deps = makeDeps(
      ws,
      cfg,
      (cmd) => {
        const isChamp = Boolean(champPkg && cmd.includes(champPkg));
        if (cmd.includes("PERF_LONG")) return { dec512k_proxy_tps: isChamp ? 17.3 : 24.5 }; // +41.6% win at 512k!
        if (cmd.includes("PERF_PRIMARY")) return { dec_tps: 60.0 };
        if (cmd.includes("GUARD_SHORT")) return { dec_tps: isChamp ? 60.0 : 56.5 }; // -5.8% short decode VGPR cost!
        if (cmd.includes("GATE")) return { ok: 1 };
        return { dec_tps: 60.0 };
      },
      ranGuards,
      (pkgDir, seq) => {
        fs.mkdirSync(path.join(pkgDir, "program"), { recursive: true });
        fs.writeFileSync(path.join(pkgDir, "model.json"), JSON.stringify({ model: "Inkling" }));
        const body =
          seq === 1
            ? `kernel.def @shared_short_attn() {\n  return\n}\n`
            : `kernel.def @shared_short_attn() {\n  // pos >= 65536 coop-LDS branch inside shared kernel\n  return\n}\n`;
        fs.writeFileSync(path.join(pkgDir, "program", "llm.loom"), body);
        fs.writeFileSync(
          path.join(pkgDir, "llm.compile-report.json"),
          JSON.stringify({ kernels: [{ name: "shared_short_attn", code_object_sha256: seq === 1 ? "aaa111" : "bbb222" }] }),
        );
      },
      ["shared_short_attn"],
    );

    await loomTry(deps, { lever: "baseline", exact: true, hypothesis: "baseline" });
    champPkg = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8")).champion.pkg;

    fs.writeFileSync(path.join(ws, "kernel.loom"), "v2_shared_branch\n");
    const res = await loomTry(deps, {
      lever: "coop-lds-inline-branch-pos65536",
      focus: "long",
      exact: true,
      minContextPos: 65536,
      hypothesis: "inline pos>=65536 branch inside shared attention kernel",
    });
    assert.equal(ranGuards.includes("SHORT"), true, "shared-kernel pos>=N branch MUST NOT skip short guard");
    assert.equal(res.status, "rework", `expected rework via Fix 1 when shared kernel regresses short guard, got ${res.status}: ${res.summary}`);
    assert.equal(openReworkItems(cfg.stateDir).length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Tightened Fix 3 (separate kernel): separate pos>=N kernel with byte-identical short code objects & IR skips short guard", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-sep-kernel-"));
  try {
    const ws = initWorkspace(tmp);
    const cfg = resolveConfig(
      {
        noiseFloorPct: 1.0,
        commands: {
          build: "BUILD_CMD PKG={pkg}",
          perf: "PERF_PRIMARY PKG={pkg}",
          perfFocus: { long: "PERF_LONG PKG={pkg}" },
          profile: "PROFILE_CMD PKG={pkg} SC={scenario}",
          gate: "GATE PKG={pkg}",
        },
        measure: {
          primary: ["dec_tps"],
          focusPrimary: { long: ["dec512k_proxy_tps"] },
          higherIsBetter: ["dec_tps", "dec512k_proxy_tps", "c4_tps"],
          minPairs: 3,
          maxPairs: 3,
          warm: false,
          guards: [
            { name: "short-tripwire", command: "GUARD_SHORT PKG={pkg}", profileScenario: "dec", marginPct: 2.0, pairs: 3, metrics: ["dec_tps"], maxContextPos: 4096 },
            { name: "long-c4", command: "GUARD_C4 PKG={pkg}", marginPct: 2.0, pairs: 3, metrics: ["c4_tps"] },
          ],
        },
        rules: { loopLimit: 0 },
      },
      { cwd: ws },
    );

    const ranGuards: string[] = [];
    let champPkg = "";
    // Build 2 adds a SEPARATE @long_attn_coop_lds kernel + host dispatch branch while @shared_short_attn IR AND
    // compiled code object hash remain byte-identical to champion!
    const deps = makeDeps(
      ws,
      cfg,
      (cmd) => {
        const isChamp = Boolean(champPkg && cmd.includes(champPkg));
        if (cmd.includes("PERF_LONG")) return { dec512k_proxy_tps: isChamp ? 17.3 : 24.5 };
        if (cmd.includes("PERF_PRIMARY")) return { dec_tps: 60.0 };
        if (cmd.includes("GUARD_C4")) return { c4_tps: 112.0 };
        if (cmd.includes("GATE")) return { ok: 1 };
        return { dec_tps: 60.0 };
      },
      ranGuards,
      (pkgDir, seq) => {
        fs.mkdirSync(path.join(pkgDir, "program"), { recursive: true });
        fs.writeFileSync(path.join(pkgDir, "model.json"), JSON.stringify({ model: "Inkling" }));
        const shortKernel = `kernel.def @shared_short_attn() {\n  return\n}\n`;
        const host =
          seq === 1
            ? `command.def @step() {\n  dispatch @shared_short_attn\n}\n`
            : `kernel.def @long_attn_coop_lds() {\n  return\n}\ncommand.def @step() {\n  // if pos >= 65536 dispatch @long_attn_coop_lds else @shared_short_attn\n}\n`;
        fs.writeFileSync(path.join(pkgDir, "program", "llm.loom"), shortKernel + host);
        const kernels =
          seq === 1
            ? [{ name: "shared_short_attn", code_object_sha256: "same_sha_111" }]
            : [
                { name: "shared_short_attn", code_object_sha256: "same_sha_111" },
                { name: "long_attn_coop_lds", code_object_sha256: "new_sha_999" },
              ];
        fs.writeFileSync(path.join(pkgDir, "llm.compile-report.json"), JSON.stringify({ kernels }));
      },
      ["shared_short_attn"],
    );

    await loomTry(deps, { lever: "baseline", exact: true, hypothesis: "baseline" });
    champPkg = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf8")).champion.pkg;

    fs.writeFileSync(path.join(ws, "kernel.loom"), "v2_separate_kernel\n");
    const res = await loomTry(deps, {
      lever: "coop-lds-separate-kernel-pos65536",
      focus: "long",
      exact: true,
      minContextPos: 65536,
      hypothesis: "separate kernel selected at pos >= 65536; short kernel code object byte-identical",
    });
    assert.equal(res.status, "kept", `expected kept, got ${res.status}: ${res.summary}`);
    assert.equal(ranGuards.includes("SHORT"), false, "separate-kernel with byte-identical short code objects should skip short guard");
    assert.equal(ranGuards.includes("C4"), true, "non-short c4 guard must still run");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verifyDispatchedKernelsIdentical rejects compiled code-object hash mismatch even when IR is identical", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-co-hash-"));
  try {
    const a = path.join(tmp, "a");
    const b = path.join(tmp, "b");
    for (const [d, h] of [
      [a, "elf_sha_1"],
      [b, "elf_sha_2"],
    ] as const) {
      fs.mkdirSync(path.join(d, "program"), { recursive: true });
      fs.writeFileSync(path.join(d, "program", "llm.loom"), "kernel.def @k1() {\n  return\n}\n");
      fs.writeFileSync(path.join(d, "llm.compile-report.json"), JSON.stringify({ kernels: [{ name: "k1", code_object_sha256: h }] }));
    }
    const v = verifyDispatchedKernelsIdentical(a, b, new Set(["k1"]));
    assert.equal(v.identical, false);
    assert.match(v.reason, /compiled code object.*changed/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("focus: 'conc' un-ignores c4_tps/c8_tps via focusMeasureCfg and guards short primary metrics", () => {
  const cfg = resolveConfig(
    {
      commands: { perf: "perf_decode.py {pkg}" },
      measure: {
        primary: ["dec_tps", "code_tps", "pf8k_tps"],
        ignore: ["c4_tps", "code_acc", "dec_acc", "ready_s"],
        focusPrimary: { conc: ["c4_tps", "c8_tps"] },
      },
    },
    { cwd: "/tmp/fake" },
  );

  const fcfg = focusMeasureCfg(cfg, "conc");
  assert.deepEqual(fcfg.measure.primary, ["c4_tps", "c8_tps"]);
  assert.equal(fcfg.measure.ignore.includes("c4_tps"), false, "c4_tps must be un-ignored for focus=conc");
  assert.equal(fcfg.measure.ignore.includes("ready_s"), true, "unrelated ignores preserved");

  const fg = focusGuards(cfg, "conc", {});
  assert.equal(fg.length, 1);
  assert.equal(fg[0].name, "primary");
  assert.deepEqual(fg[0].metrics, ["dec_tps", "code_tps", "pf8k_tps"]);
});
