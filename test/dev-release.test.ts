import test from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  appendAwayReleaseLog,
  dedupeSiblingWins,
  preflightDevChecksPlan,
  shouldCutDevRelease,
  validateCheckVerdict,
  validateRenderedCard,
  verifyCreditsNoShrinkage,
} from "../lib/devrelease.ts";

const ALL_PASS = {
  microCheckPass: true,
  devlabFuncGatesDetPass: true,
  shortSelfConsistencyPass: true,
  touchesPrefillOrCache: true,
  chunkingAndPrefixEndpointPass: true,
  coldCard3SessionsDone: true,
  creditsNoShrinkagePass: true,
};

test("devrelease: refuses main, enforces 21:50 PT dev minimum (a-d), triggers on >=2% headline/long-ctx gain or 90m or E3, dedupes S09/S10, logs away-20261201.md", () => {
  // 0. Zero-check / 0s runtime MUST be HARD FAIL even if JSON says verdict="PASS"!
  const emptyPass = validateCheckVerdict({ verdict: "PASS", total_seconds: 0.0, checks: {} });
  assert.equal(emptyPass.ok, false);
  assert.ok(emptyPass.reason?.includes("zero executed checks"));
  const zeroSec = validateCheckVerdict({ verdict: "PASS", total_seconds: 0.0, checks: { logits: { pass: true } } });
  assert.equal(zeroSec.ok, false);
  assert.ok(zeroSec.reason?.includes("non-positive runtime"));
  assert.equal(validateCheckVerdict({ verdict: "PASS", total_seconds: 12.4, checks: { logits: { pass: true } } }).ok, true);

  // 0b. Renderer check: refuse 0.0 L3 values, stale README numbers, or unchanged headlines for a new programs_sha256!
  const sampleMed = { decode: 71.9, decode_2k: 57.3, decode_32k: 52.6, prefill_1k: 2210.1, prefill_2k: 2502.0, prefill_8k: 2675.2, prefill_16k: 2537.4, prefill_32k: 2411.7, streams4: 124.3 };
  const badZeroL3 = validateRenderedCard({ readmeText: "71.9 52.6 2411.7 124.3", medians: sampleMed, l3Metrics: { dec64k_tps: 0.0, dec128k_tps: 0.0 } });
  assert.equal(badZeroL3.ok, false);
  assert.ok(badZeroL3.errors.some((e) => e.includes("never publish 0.0")));
  const badStaleReadme = validateRenderedCard({ readmeText: "70.4 53.0 2413.2 111.2", medians: sampleMed });
  assert.equal(badStaleReadme.ok, false);
  assert.ok(badStaleReadme.errors.some((e) => e.includes("stale measurements.loom")));
  const badSameProg = validateRenderedCard({
    readmeText: "71.9 52.6 2411.7 124.3", medians: sampleMed, prevMedians: { ...sampleMed },
    programsSha256: "new_sha_aaa", prevProgramsSha256: "old_sha_bbb",
  });
  assert.equal(badSameProg.ok, false);
  const goodCard = validateRenderedCard({
    readmeText: "71.9 52.6 2411.7 124.3", medians: sampleMed, l3Metrics: { dec64k_tps: 44.2, dec128k_tps: 34.1 },
    programsSha256: "new_sha_aaa", prevProgramsSha256: "old_sha_bbb", prevMedians: { ...sampleMed, decode: 70.4 },
  });
  assert.equal(goodCard.ok, true, goodCard.errors.join("; "));

  // 1. Hard refusal on main!
  assert.throws(
    () => shouldCutDevRelease({ targetBranch: "main", headlineDeltasPct: { dec131k: 9.2 }, stackedWinsCount: 1, minutesSinceLastRelease: 100, checks: ALL_PASS }),
    /MUST target 'dev' only/,
  );

  // 2. Refuses release when conditional prefill/cache check (d) is missing on a prefill/cache change, but allows non-prefill changes without (d)!
  const blocked = shouldCutDevRelease({
    targetBranch: "dev",
    headlineDeltasPct: { dec131k: 9.21 },
    stackedWinsCount: 1,
    minutesSinceLastRelease: 20,
    checks: { ...ALL_PASS, touchesPrefillOrCache: true, chunkingAndPrefixEndpointPass: false },
  });
  assert.equal(blocked.cut, false);
  assert.deepEqual(blocked.missingChecks, ["chunkingAndPrefixEndpointPass"]);

  const okNonPrefill = shouldCutDevRelease({
    targetBranch: "dev",
    headlineDeltasPct: { dec: 2.5 },
    stackedWinsCount: 1,
    minutesSinceLastRelease: 20,
    checks: { ...ALL_PASS, touchesPrefillOrCache: false, chunkingAndPrefixEndpointPass: false },
  });
  assert.equal(okNonPrefill.cut, true);

  // 3. Triggers on >= +2% long-context gain (S10 dec131k +9.21%)
  const winCut = shouldCutDevRelease({
    targetBranch: "dev",
    headlineDeltasPct: { dec131k: 9.21, pf131k: 2.41 },
    stackedWinsCount: 1,
    minutesSinceLastRelease: 15,
    checks: ALL_PASS,
  });
  assert.equal(winCut.cut, true);
  assert.match(winCut.trigger || "", /dec131k \+9\.21%/);

  // 4. Triggers at >= 90 min with accumulated wins even if gain < 2%
  const timeCut = shouldCutDevRelease({
    targetBranch: "dev",
    headlineDeltasPct: { dec: 1.4 },
    stackedWinsCount: 1,
    minutesSinceLastRelease: 95,
    checks: ALL_PASS,
  });
  assert.equal(timeCut.cut, true);

  // 5. Triggers on E3 presets alone when ready
  const e3Cut = shouldCutDevRelease({
    targetBranch: "dev",
    headlineDeltasPct: {},
    stackedWinsCount: 0,
    minutesSinceLastRelease: 10,
    e3PresetsReady: true,
    checks: ALL_PASS,
  });
  assert.equal(e3Cut.cut, true);

  // 6. Dedupe S09 & S10 -> keeps only S10!
  const deduped = dedupeSiblingWins([
    { name: "S10_coldpf_v5_gate64k_linux" },
    { name: "S09_coldpf_v5_gate64k_sl256k" },
    { name: "S14_midpf_primary" },
  ]);
  assert.deepEqual(deduped.map((x) => x.name), ["S10_coldpf_v5_gate64k_linux", "S14_midpf_primary"]);

  // 7. CREDITS no shrinkage
  assert.equal(verifyCreditsNoShrinkage("| a |\n| b |\n", "| a |\n").ok, false);
  assert.equal(verifyCreditsNoShrinkage("| a |\n| b |\n", "| a |\n| b |\n| c |\n").ok, true);

  // 8. Away log idempotent by HF dev SHA
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-away-"));
  const lp = path.join(dir, "away-20261201.md");
  assert.equal(appendAwayReleaseLog(lp, { tsPt: "2026-12-02 22:00 PT", hfDevSha: "abc123", title: "S10", programsSha256: "111122223333", deltasSummary: "dec131k +9.2%", siteCheckPass: true }), true);
  assert.equal(appendAwayReleaseLog(lp, { tsPt: "2026-12-02 22:05 PT", hfDevSha: "abc123", title: "S10", programsSha256: "111122223333", deltasSummary: "dec131k +9.2%", siteCheckPass: true }), false);
  fs.rmSync(dir, { recursive: true, force: true });

  // 9. Structural preflight guard catches missing --p01-pkg on gate_prefix_reuse --checks logits BEFORE taking GPU lock!
  assert.throws(
    () => preflightDevChecksPlan([{ name: "prefix", argv: ["python", "gate_prefix_reuse.py", "/pkg", "--checks", "logits"] }], () => true),
    /requires --p01-pkg/,
  );
  assert.throws(
    () => preflightDevChecksPlan([{ name: "sc", argv: ["python", "gate_self_consistency.py", "/pkg"] }], () => true),
    /requires existing LOOM_VENV/,
  );
  const preOk = preflightDevChecksPlan([
    { name: "prefix", argv: ["python", "gate_prefix_reuse.py", "/pkg", "--p01-pkg", "/pkg-p01", "--checks", "logits"] },
    { name: "sc", argv: ["python", "gate_self_consistency.py", "/pkg"], env: { LOOM_VENV: "/venv03" } },
  ], () => true);
  assert.equal(preOk.ok, true);
  assert.equal(preOk.plan.length, 2);

  // 10. Real --help arg validation catches missing required --kit AND unknown --n-seeds on real Python script!
  const pyDir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-pyhelp-"));
  const fakeScript = path.join(pyDir, "fake_gate.py");
  fs.writeFileSync(fakeScript, "import argparse\nap=argparse.ArgumentParser()\nap.add_argument('pkg')\nap.add_argument('--kit', required=True)\nap.add_argument('--seeds', type=int, default=8)\nap.parse_args()\n");
  assert.throws(
    () => preflightDevChecksPlan([{ name: "missing-kit", argv: ["python3", fakeScript, pyDir] }]),
    /missing required flag --kit/,
  );
  assert.throws(
    () => preflightDevChecksPlan([{ name: "bad-flag", argv: ["python3", fakeScript, pyDir, "--kit", pyDir, "--n-seeds", "8"] }]),
    /unknown flag --n-seeds/,
  );
  assert.equal(
    preflightDevChecksPlan([{ name: "good-args", argv: ["python3", fakeScript, pyDir, "--kit", pyDir, "--seeds", "8"] }]).ok,
    true,
  );
  fs.rmSync(pyDir, { recursive: true, force: true });

  // 11. validateRenderedCard checks siteMetrics === README table values (catches drafted 140.2 vs undrafted 128.5!)
  const sampleReadme =
    "| decode tok/s, short prompt | 30.3 | 71.6 | +136 % |\n" +
    "| decode tok/s, 2k context | 37.2 | 57.0 | +53 % |\n" +
    "| decode tok/s, 32k context | 28.5 | 52.4 | +84 % |\n" +
    "| decode tok/s, code prompt | 37.2 | 103.1 | +177 % |\n" +
    "| prefill tok/s, 1k prompt | 1800 | 2213.5 | +23 % |\n" +
    "| prefill tok/s, 2k prompt | 1800 | 2504.3 | +39 % |\n" +
    "| prefill tok/s, 8k prompt | 1800 | 2689.3 | +49 % |\n" +
    "| prefill tok/s, 16k prompt | 1800 | 2541.7 | +41 % |\n" +
    "| prefill tok/s, 32k prompt | 1800 | 2416.2 | +34 % |\n" +
    "| 4 streams, aggregate tok/s (drafting off) | 66.3 | 128.5 | +94 % |\n";
  const baseMeds = {
    decode: 71.6, decode_2k: 57.0, decode_32k: 52.4, decode_code: 103.1,
    prefill_1k: 2213.5, prefill_2k: 2504.3, prefill_8k: 2689.3, prefill_16k: 2541.7, prefill_32k: 2416.2, streams4: 128.5,
  };
  const mismatch = validateRenderedCard({ readmeText: sampleReadme, medians: baseMeds, siteMetrics: { ...baseMeds, streams4: 140.2 } });
  assert.equal(mismatch.ok, false);
  assert.ok(mismatch.errors.some((e) => e.includes("streams4=140.2 disagrees with README table value 128.5")));
  const matched = validateRenderedCard({ readmeText: sampleReadme, medians: baseMeds, siteMetrics: baseMeds });
  assert.equal(matched.ok, true);
});
