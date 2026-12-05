// Tests for verdict-preserving rig3 throughput speedups:
//   (1) runnersToStart() keeps runner-local starting when trial.localTimed=false & trial.spread.enabled=true
//       so local executes timing-free spread gates in parallel (~21 min saved on rig3 per keep).
//   (2) redundantGuardSkip() skips already-resolved guards (e.g. guard long after focus=long/longprefill,
//       guard c4 after focus=conc) ONLY when every metric's 95% CI resolved strictly inside -marginPct at >= g.pairs;
//       never skips blind, acceptance, --depth 0, greedy tripwire, uncertain, or regressed guards.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/rig3-throughput.test.ts

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { resolveConfig, type GuardRegime } from "../lib/config.ts";
import { JobStore } from "../lib/jobs.ts";
import type { Decided } from "../lib/measure.ts";
import { RUNNER_JOB, runnersToStart } from "../lib/pause.ts";
import { redundantGuardSkip } from "../lib/trial.ts";

test("runnersToStart starts local spread-gate worker even when trial.localTimed=false", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "loom-spread-local-"));
  try {
    const cfg = resolveConfig(
      {
        commands: { gate: "gate.py {pkg}" },
        boxes: [{ name: "rig3", host: "user@rig3", workspace: "/r/ws", enabled: true }],
        trial: { localTimed: false, spread: { enabled: true } },
      },
      { cwd: ws },
    );
    const store = new JobStore(path.join(cfg.stateDir, "jobs"));
    const jobs = runnersToStart(cfg, store, [{ focus: "long" }]);
    const names = jobs.map((j) => j.name);
    assert.ok(names.includes(`${RUNNER_JOB}-rig3`), "rig3 runner should start");
    assert.ok(names.includes(RUNNER_JOB), "local runner MUST start to serve timing-free spread gates");

    // When spread is disabled and localTimed=false, local runner should NOT start.
    const cfgNoSpread = resolveConfig(
      {
        commands: { gate: "gate.py {pkg}" },
        boxes: [{ name: "rig3", host: "user@rig3", workspace: "/r/ws", enabled: true }],
        trial: { localTimed: false, spread: { enabled: false } },
      },
      { cwd: ws },
    );
    const names2 = runnersToStart(cfgNoSpread, store, [{ focus: "long" }]).map((j) => j.name);
    assert.equal(names2.includes(RUNNER_JOB), false, "local runner must not start when spread is off and localTimed=false");
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test("redundantGuardSkip skips guard long/c4 only when all metrics resolved OK in perf at >= g.pairs", () => {
  const cfg = resolveConfig({}, { cwd: "/tmp/fake" });
  const longGuard: GuardRegime = {
    name: "long",
    command: "perf_decode.py {pkg} --context 32000,64000 --temperature 1 --seed 42",
    marginPct: 2.0,
    pairs: 3,
    metrics: ["dec32k_tps", "pf32k_tps", "dec64k_tps", "pf64k_tps"],
  };
  const c4Guard: GuardRegime = {
    name: "c4",
    command: "perf_decode.py {pkg} --part c4 --temperature 1 --seed 42",
    marginPct: 2.0,
    pairs: 2,
    metrics: ["c4_tps"],
  };

  // All 4 long metrics resolved strictly inside -2% CI at n=3 -> SAFE SKIP!
  const goodDecided = {
    verdict: "better",
    comparisons: {
      dec32k_tps: { base: 54, cand: 55, deltaPct: 1.8, ciLowPct: 0.4, ciHighPct: 3.2, pValue: 0.01, pairs: 3, verdict: "better" },
      pf32k_tps: { base: 1400, cand: 1402, deltaPct: 0.1, ciLowPct: -0.6, ciHighPct: 0.8, pValue: 0.7, pairs: 3, verdict: "inconclusive" },
      dec64k_tps: { base: 44, cand: 44.2, deltaPct: 0.4, ciLowPct: -0.5, ciHighPct: 1.3, pValue: 0.3, pairs: 3, verdict: "inconclusive" },
      pf64k_tps: { base: 960, cand: 965, deltaPct: 0.5, ciLowPct: -0.4, ciHighPct: 1.4, pValue: 0.2, pairs: 3, verdict: "inconclusive" },
      c4_tps: { base: 112, cand: 130, deltaPct: 16.0, ciLowPct: 14.0, ciHighPct: 18.0, pValue: 0.001, pairs: 3, verdict: "better" },
    },
  } as unknown as Decided;

  assert.ok(redundantGuardSkip(longGuard, goodDecided, cfg)?.includes("already resolved"));
  assert.ok(redundantGuardSkip(c4Guard, goodDecided, cfg)?.includes("already resolved"));

  // If ANY metric's CI crosses -marginPct (uncertain!), MUST NOT SKIP!
  const uncertainDecided = structuredClone(goodDecided);
  uncertainDecided.comparisons.pf64k_tps.ciLowPct = -2.5;
  assert.equal(redundantGuardSkip(longGuard, uncertainDecided, cfg), undefined);

  // If pairs < g.pairs, MUST NOT SKIP!
  const shortPairs = structuredClone(goodDecided);
  shortPairs.comparisons.pf64k_tps.pairs = 2;
  assert.equal(redundantGuardSkip(longGuard, shortPairs, cfg), undefined);

  // Never skips greedy tripwire (no --temperature), --depth 0, or blind/acceptance guards!
  const greedy: GuardRegime = { name: "tripwire-greedy", command: "perf_decode.py {pkg}", marginPct: 3.0, pairs: 2, metrics: ["dec_tps"] };
  const d0: GuardRegime = { name: "undrafted-d0", command: "perf_decode.py {pkg} --depth 0 --temperature 1", marginPct: 2.0, pairs: 2, metrics: ["dec_tps"] };
  const blind: GuardRegime = { name: "heldout", command: "perf_decode.py {pkg} --temperature 1 --heldout x.json", marginPct: 2.0, pairs: 3, blind: true, when: "acceptance", metrics: ["c4_tps"] };
  const withDec = structuredClone(goodDecided);
  withDec.comparisons.dec_tps = { base: 60, cand: 61, deltaPct: 1.6, ciLowPct: 0.5, ciHighPct: 2.7, pValue: 0.01, pairs: 3, verdict: "better" } as any;
  assert.equal(redundantGuardSkip(greedy, withDec, cfg), undefined);
  assert.equal(redundantGuardSkip(d0, withDec, cfg), undefined);
  assert.equal(redundantGuardSkip(blind, withDec, cfg), undefined);
});
