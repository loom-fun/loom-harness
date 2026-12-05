// Guard regimes: non-inferiority on the regimes a change was not aimed at.
//
//   node --test test/guards.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { judgeGuard } from "../lib/guards.ts";
import type { Round } from "../lib/measure.ts";

const cfg = resolveConfig({}, { cwd: "/" });
const g = { name: "long32k", command: "x", marginPct: 2, pairs: 2 };
const rounds = (champ: number[], trial: number[], key = "dec32k_tps"): Round[] => champ.map((c, i) => ({ champ: { [key]: c, ready_s: 10 }, trial: { [key]: trial[i], ready_s: 11 }, tempChamp: 50, tempTrial: 50 }));

test("a guard metric clearly within the margin is ok", () => {
  const r = judgeGuard(g, rounds([37.7, 37.8, 37.7, 37.8], [37.6, 37.7, 37.6, 37.7]), cfg);
  assert.equal(r.verdict, "ok", r.detail);
  assert.deepEqual(r.metrics.map((m) => m.metric), ["dec32k_tps"], "server start time is not guarded");
});

test("a guard metric clearly worse than the margin is a regression", () => {
  const r = judgeGuard(g, rounds([37.7, 37.8, 37.7, 37.8], [35.0, 35.1, 35.0, 35.1]), cfg);
  assert.equal(r.verdict, "regressed");
  assert.match(r.detail, /dec32k_tps -7\.\d\d%/);
});

test("too noisy to show it is within the margin is uncertain, not ok", () => {
  const r = judgeGuard(g, rounds([37, 39], [38.5, 36.4]), cfg);
  assert.equal(r.verdict, "uncertain", r.detail);
});

test("lower-is-better guard metrics (ms) are judged in their better direction", () => {
  const r = judgeGuard({ ...g, name: "ttft" }, rounds([1000, 1002, 1001, 1000], [1100, 1101, 1102, 1100], "ttft_ms"), cfg);
  assert.equal(r.verdict, "regressed");
});

test("a guard re-measures a transient slow round instead of letting it widen the interval", async () => {
  const { runGuards } = await import("../lib/guards.ts");
  const cfg = resolveConfig({ measure: { guards: [{ name: "long32k", command: "x", marginPct: 2, pairs: 4, metrics: ["dec32k_tps"] }] } }, { cwd: "/" });
  let calls = 0;
  // One slow-mode run of the trial arm (call 3: rounds alternate AB, BA; -15%); every other run is the same speed.
  const runCommand = async (_c: string, pkg: string) => {
    calls++;
    return { ok: true as const, metrics: { dec32k_tps: pkg === "trial" && calls === 3 ? 42.5 : 50 } };
  };
  const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 2 ** 30 };
  const [g] = await runGuards({ cfg, probe, sleep: async () => {}, runPerf: async () => ({ ok: false, detail: "unused" }), runCommand }, cfg, "champ", "trial");
  assert.equal(g.verdict, "ok", g.detail);
  assert.equal(calls, 10, "4 pairs, then the outlier round once more");
});

test("a guard's first look is sized from the calibrated floors, so it can resolve its margin (capped)", async () => {
  const { guardPairs } = await import("../lib/guards.ts");
  const gr = { name: "d0", command: "x", marginPct: 2, pairs: 2, metrics: ["dec_tps"] };
  assert.equal(guardPairs(gr, { dec_tps: 1.0 }, 10, 8), 3, "a 1% half-width at 10 pairs resolves 2% at 3 pairs");
  assert.equal(guardPairs(gr, { dec_tps: 3.0 }, 10, 8), 8, "capped at guardMaxPairs");
  assert.equal(guardPairs(gr, {}, 10, 8), 2, "no calibration: the configured pairs");
});

test("still uncertain at the cap: passes when every estimate is within the margin (t16, t63), is rejected when one is worse", async () => {
  const { settleUncertain } = await import("../lib/guards.ts");
  const res = (gains: number[]) => ({
    verdict: "uncertain" as const,
    pairs: 4,
    detail: "d",
    metrics: gains.map((g, i) => ({ metric: `m${i}`, gainPct: g, lowPct: -4, highPct: 7, verdict: (i === 0 ? "ok" : "uncertain") as "ok" | "uncertain" })),
  });
  const pass = settleUncertain(res([0.58, 1.43]), 2);
  assert.equal(pass.verdict, "ok");
  assert.match(pass.detail, /still uncertain after 4 pairs, but every estimate is within the 2% margin: passed/);
  // t63: dec_tps -0.04% [-0.76%, +0.68%] was "uncertain" after 47 min of guards; within a 2% margin it passes now.
  assert.equal(settleUncertain(res([0.58, -0.04]), 2).verdict, "ok");
  const bad = settleUncertain(res([0.58, -2.4]), 2);
  assert.equal(bad.verdict, "regressed");
  assert.match(bad.detail, /m1's estimate -2\.40% is worse than the 2% margin: rejected/);
});

test("guards run cheapest first by past seconds per pair (unknown ones keep their place after), and stop at the first that is not ok", async () => {
  const { runGuards, orderGuards, guardCosts } = await import("../lib/guards.ts");
  const costs = guardCosts([
    { guards: [{ name: "long", pairs: 2, seconds: 1200 }, { name: "d0", pairs: 2, seconds: 300 }] },
    { guards: [{ name: "long", pairs: 4, seconds: 2000 }, { name: "d0", pairs: 2, seconds: 340 }, { name: "c4", pairs: 2, seconds: 500 }] },
    { guards: [{ name: "d0", pairs: 2, seconds: 320 }] },
  ]);
  assert.deepEqual(costs, { long: 600, d0: 160, c4: 250 }, "median seconds per pair");
  const gs = ["long", "new", "c4", "d0"].map((name) => ({ name, command: name, marginPct: 2, pairs: 2 }));
  assert.deepEqual(orderGuards(gs, costs).map((g) => g.name), ["d0", "c4", "long", "new"]);
  assert.deepEqual(orderGuards(gs).map((g) => g.name), ["long", "new", "c4", "d0"], "no history: configured order");
  // c4 regresses: long and new never run.
  const cfg = resolveConfig({ measure: { guards: gs.map((g) => ({ ...g, metrics: ["x_tps"] })) } }, { cwd: "/" });
  const ran: string[] = [];
  const runCommand = async (c: string, pkg: string) => {
    ran.push(c);
    return { ok: true as const, metrics: { x_tps: pkg === "trial" && c === "c4" ? 90 : 100 } };
  };
  const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 2 ** 30 };
  const out = await runGuards({ cfg, probe, sleep: async () => {}, runPerf: async () => ({ ok: false, detail: "unused" }), runCommand }, cfg, "champ", "trial", {}, costs);
  assert.deepEqual(out.map((r) => [r.name, r.verdict]), [["d0", "ok"], ["c4", "regressed"]]);
  assert.deepEqual([...new Set(ran)], ["d0", "c4"]);
  assert.ok(out.every((r) => typeof r.seconds === "number"), "each guard's wall time is recorded");
});

test("an uncertain guard doubles its pairs up to guardMaxPairs before it is settled, instead of being rejected at 2", async () => {
  const { runGuards } = await import("../lib/guards.ts");
  const cfg = resolveConfig({ measure: { guardMaxPairs: 8, guards: [{ name: "undrafted-d0", command: "x", marginPct: 2, pairs: 2, metrics: ["code_tps"] }] } }, { cwd: "/" });
  // The candidate is +1.5% with run-to-run noise of a few percent: uncertain at 2 pairs.
  const noise = [3, -3, 2.5, -2.5, 1, -1, 0.5, -0.5, 2, -2, 1.5, -1.5, 0, 0, 1, -1];
  let calls = 0;
  const runCommand = async (_c: string, pkg: string) => {
    const n = noise[calls++ % noise.length]; // each run its own noise, so pairs disagree
    return { ok: true as const, metrics: { code_tps: (pkg === "trial" ? 71.05 : 70) * (1 + n / 100) } };
  };
  const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 2 ** 30 };
  const [g] = await runGuards({ cfg, probe, sleep: async () => {}, runPerf: async () => ({ ok: false, detail: "unused" }), runCommand }, cfg, "champ", "trial");
  assert.equal(g.verdict, "ok", g.detail);
  assert.ok(g.pairs > 2, `measured ${g.pairs} pairs`);
});

test("guardExtendPairs: an uncertain guard worse than half its margin is measured to the extended pairs; one near zero stops at guardMaxPairs", async () => {
  const { runGuards } = await import("../lib/guards.ts");
  const run = async (deltaPct: number) => {
    const cfg = resolveConfig({ measure: { guardMaxPairs: 4, guardExtendPairs: 10, guards: [{ name: "primary", command: "x", marginPct: 0.5, pairs: 3, metrics: ["dec_tps"] }] } }, { cwd: "/" });
    // Trial-arm noise of about +-0.7% per pair (mean ~0): uncertain at 4 pairs against a 0.5% margin.
    const noise = [0.8, -0.7, -0.6, 0.9, 0.5, -0.8, -0.6, 0.6, 0.7, -0.5];
    let trials = 0;
    const runCommand = async (_c: string, pkg: string) => {
      if (pkg !== "trial") return { ok: true as const, metrics: { dec_tps: 50 } };
      return { ok: true as const, metrics: { dec_tps: 50 * (1 + (deltaPct + noise[trials++ % noise.length]) / 100) } };
    };
    const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 2 ** 30 };
    const [g] = await runGuards({ cfg, probe, sleep: async () => {}, runPerf: async () => ({ ok: false, detail: "unused" }), runCommand }, cfg, "champ", "trial");
    return g;
  };
  const bad = await run(-0.4);
  assert.equal(bad.pairs, 10, bad.detail);
  assert.match(bad.detail, /extended from 4 to 10 pairs: an estimate was worse than half the 0\.5% margin/);
  const fine = await run(0.1);
  assert.ok(fine.pairs <= 4, fine.detail);
  assert.doesNotMatch(fine.detail, /extended/);
});

test("a blind guard says pass or fail per metric, with no numbers; atLeastPct fails a geometric mean that fell", async () => {
  const { runGuards } = await import("../lib/guards.ts");
  const run = async (gains: Record<string, number>) => {
    const cfg = resolveConfig({ measure: { guardMaxPairs: 3, guards: [{ name: "heldout", command: "x", marginPct: 2, pairs: 3, blind: true, atLeastPct: { ho_tps: 0 }, metrics: ["ho1_tps", "ho2_tps", "ho_tps"] }] } }, { cwd: "/" });
    const runCommand = async (_c: string, pkg: string) => ({ ok: true as const, metrics: Object.fromEntries(Object.entries(gains).map(([k, g]) => [k, 50 * (pkg === "trial" ? 1 + g / 100 : 1)])) });
    const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 2 ** 30 };
    const [g] = await runGuards({ cfg, probe, sleep: async () => {}, runPerf: async () => ({ ok: false, detail: "unused" }), runCommand }, cfg, "champ", "trial");
    return g;
  };
  const ok = await run({ ho1_tps: 1, ho2_tps: 0.5, ho_tps: 0.75 });
  assert.equal(ok.verdict, "ok");
  assert.equal(ok.detail, "blind: ho1_tps PASS, ho2_tps PASS, ho_tps PASS (3 pairs; margin 2%)");
  assert.ok(ok.metrics.every((m) => Number.isNaN(m.gainPct)), "no numbers kept");
  const fell = await run({ ho1_tps: 0.5, ho2_tps: -1, ho_tps: -0.25 });
  assert.equal(fell.verdict, "regressed");
  assert.equal(fell.detail, "blind: ho1_tps PASS, ho2_tps PASS, ho_tps FAIL (3 pairs; margin 2%)");
  const lost = await run({ ho1_tps: 3, ho2_tps: -5, ho_tps: -1 });
  assert.match(lost.detail, /ho2_tps FAIL/);
  assert.doesNotMatch(lost.detail, /\d+\.\d+%/);
});

test("guards under a user-approved trade: its loss metrics get the larger of the guard margin and the trade's bound; other metrics keep the margin", async () => {
  const { judgeGuard, settleUncertain } = await import("../lib/guards.ts");
  const { resolveConfig } = await import("../lib/config.ts");
  const base = resolveConfig({}, { cwd: "/" });
  const traded = { ...base, measure: { ...base.measure, approvedTrade: { name: "q11", env: "^SPEC_CTX_MAX$", gains: { dec32k_tps: 20 }, losses: { pf32k_tps: 2.5 } } } };
  const g = { name: "long", command: "x", marginPct: 2, pairs: 4, metrics: ["pf32k_tps", "dec64k_tps"] } as any;
  const rounds = [0, 1, 2, 3, 4, 5].map((i) => ({ champ: { pf32k_tps: 2100, dec64k_tps: 40 }, trial: { pf32k_tps: 2100 * 0.978 + i * 0.01, dec64k_tps: 40 * 0.978 + i * 0.0001 } }));
  const off = judgeGuard(g, rounds, base);
  assert.equal(off.metrics.find((m) => m.metric === "pf32k_tps")!.verdict, "regressed", "pf32k -2.2% is beyond the 2% margin");
  const on = judgeGuard(g, rounds, traded as any);
  assert.equal(on.metrics.find((m) => m.metric === "pf32k_tps")!.verdict, "ok", "within the approved 2.5%");
  assert.equal(on.metrics.find((m) => m.metric === "dec64k_tps")!.verdict, "regressed", "not a trade metric: still the guard's 2%");
  assert.equal(on.verdict, "regressed");
  const unsure = { verdict: "uncertain" as const, pairs: 8, detail: "d", metrics: [{ metric: "pf32k_tps", gainPct: -2.2, lowPct: -3, highPct: -1.4, verdict: "uncertain" as const }] };
  assert.equal(settleUncertain(unsure, 2).verdict, "regressed");
  assert.equal(settleUncertain(unsure, 2, { pf32k_tps: 2.5 }).verdict, "ok");
});

test("effectiveGuardForTrial: fix:true drops 0% atLeastPct bar and uses marginPct, while non-fix keeps atLeastPct", async () => {
  const { effectiveGuardForTrial, runGuards } = await import("../lib/guards.ts");
  const { resolveConfig } = await import("../lib/config.ts");
  const heldout = {
    name: "heldout",
    command: "fake",
    marginPct: 2,
    pairs: 3,
    when: "acceptance" as const,
    blind: true,
    atLeastPct: { ho_tps: 0 },
    atLeastPctOnFix: false as const,
    metrics: ["ho1_tps", "ho2_tps", "ho3_tps", "ho_tps"],
  };

  // Non-fix keeps atLeastPct { ho_tps: 0 }; fix:true drops it while keeping marginPct: 2.
  const forNormal = effectiveGuardForTrial(heldout, false);
  const forFix = effectiveGuardForTrial(heldout, true);
  assert.deepEqual(forNormal.atLeastPct, { ho_tps: 0 });
  assert.equal(forFix.atLeastPct, undefined);
  assert.equal(forFix.marginPct, 2);

  // Simulate ho_tps = -0.4% (within 2% marginPct, below 0% atLeastPct): non-fix FAILS, fix:true PASSES.
  const makeMd = (dropPct: number) => ({
    cfg: resolveConfig({}, { cwd: "/" }),
    probe: { procs: async () => [], busy: () => [0], tempC: () => 40, exists: () => false, memAvailableBytes: () => 1e11 },
    sleep: async () => {},
    runPerf: async () => ({ ok: false as const, detail: "unused" }),
    runCommand: async (_cmd: string, target: string) => ({
      ok: true as const,
      metrics: target === "champ"
        ? { ho1_tps: 100, ho2_tps: 100, ho3_tps: 100, ho_tps: 100 }
        : { ho1_tps: 100, ho2_tps: 100, ho3_tps: 100, ho_tps: 100 * (1 - dropPct / 100) },
    }),
  });
  const baseCfg = resolveConfig({ measure: { guards: [forNormal] } }, { cwd: "/" });
  const fixCfg = resolveConfig({ measure: { guards: [forFix] } }, { cwd: "/" });
  const rNorm = await runGuards(makeMd(0.4) as any, baseCfg, "champ", "trial", {});
  assert.equal(rNorm[0].verdict, "regressed", "non-fix trial must fail ho_tps -0.4% under atLeastPct: { ho_tps: 0 }");
  const rFixOk = await runGuards(makeMd(0.4) as any, fixCfg, "champ", "trial", {});
  assert.equal(rFixOk[0].verdict, "ok", "fix:true trial within 2% marginPct must pass");
  const rFixBad = await runGuards(makeMd(3.0) as any, fixCfg, "champ", "trial", {});
  assert.equal(rFixBad[0].verdict, "regressed", "fix:true trial regressing -3.0% must still fail 2% marginPct guard");
});
