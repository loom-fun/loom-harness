// Rounds, the decision over them, thermal-drift dropping, and truncated reporting. Injected probe and perf.
//
//   node --test test/measure.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import type { Probe } from "../lib/gpu.ts";
import { type PerfResult, type Round, decide, fmtPct, largestGainPct, meanMetrics, runRounds, trunc2, usableRounds } from "../lib/measure.ts";

const cfg = resolveConfig({ noiseFloorPct: 1 }, { cwd: "/" });
const round = (champ: number, trial: number, tc?: number, tt?: number): Round => ({ champ: { dec_tps: champ }, trial: { dec_tps: trial }, tempChamp: tc, tempTrial: tt });

test("a consistent six-round win is better; the reason names the metric and its interval", () => {
  const d = decide(Array.from({ length: 6 }, (_, i) => round(50 + (i % 2) * 0.1, 53 + (i % 2) * 0.1)), cfg);
  assert.equal(d.verdict, "better");
  assert.match(d.reason, /dec_tps \+[56]\.\d\d% \[\+[56]\.\d\d%, \+[56]\.\d\d%\]/);
});

test("rounds whose arms started far apart in temperature are dropped, and too few left is inconclusive", () => {
  const rounds = [round(50, 53, 50, 52), round(50, 53, 50, 75), round(50, 53, 50, 76), round(50, 53, 49, 80), round(50, 53, 50, 51), round(50, 53, 50, 82)];
  const u = usableRounds(rounds, 8);
  assert.equal(u.used.length, 2);
  assert.equal(u.dropped, 4);
  const d = decide(rounds, cfg);
  assert.equal(d.verdict, "inconclusive");
  assert.match(d.reason, /only 2 usable round.*4 dropped.*thermal drift/);
});

test("a regression on a secondary metric still rejects, an unresolved secondary metric does not block", () => {
  const c2 = resolveConfig({ noiseFloorPct: 1, measure: { primary: ["dec_tps"] } }, { cwd: "/" });
  const wobble = [1, -1, 2, -2, 1.5, -1.5];
  const rounds: Round[] = wobble.map((w, i) => ({ champ: { dec_tps: 50, pf_tps: 1000 }, trial: { dec_tps: 53, pf_tps: 1000 * (1 + w / 10) }, tempChamp: 50, tempTrial: 50 }));
  assert.equal(decide(rounds, c2).verdict, "better", "noisy secondary metric is ignored");
  const worse = rounds.map((r) => ({ ...r, trial: { ...r.trial, pf_tps: 900 } }));
  assert.equal(decide(worse, c2).verdict, "worse", "a clear regression elsewhere rejects");
});

test("ignored metrics never decide", () => {
  const c2 = resolveConfig({ noiseFloorPct: 1, measure: { ignore: ["dec_tps"] } }, { cwd: "/" });
  assert.equal(decide(Array.from({ length: 6 }, () => round(50, 20)), c2).comparisons.dec_tps, undefined);
});

test("reporting truncates toward zero at two decimals, so a result never reads better than it measured", () => {
  assert.equal(trunc2(5.999), 5.99);
  assert.equal(trunc2(5.999999999999), 6, "floating-point error in an exact value is not truncated");
  assert.equal(trunc2(-5.999), -5.99);
  assert.equal(fmtPct(1.118), "+1.11%");
  assert.equal(fmtPct(-0.019), "-0.01%");
  assert.equal(fmtPct(NaN), "n/a");
});

test("the largest gain is in the better direction whatever the metric's orientation", () => {
  const rounds = Array.from({ length: 6 }, () => ({ champ: { step_ms: 40, dec_tps: 50 }, trial: { step_ms: 36, dec_tps: 52 }, tempChamp: 50, tempTrial: 50 }));
  const d = decide(rounds, cfg);
  assert.ok(Math.abs(largestGainPct(d, cfg) - 10) < 0.01, `got ${largestGainPct(d, cfg)}`);
});

test("means are per arm over all rounds", () => {
  assert.deepEqual(meanMetrics([round(50, 52), round(50, 54)], "trial"), { dec_tps: 53 });
  assert.deepEqual(meanMetrics([round(40, 52), round(60, 54)], "champ"), { dec_tps: 50 });
});

const quiet = (temps: number[] = []): Probe => {
  let i = 0;
  return { procs: async () => [], busy: () => [1], tempC: () => (temps.length ? temps[Math.min(i++, temps.length - 1)] : 50), exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
};

test("runRounds alternates the order each round and continues the alternation when extended", async () => {
  const order: string[] = [];
  const runPerf = async (pkg: string): Promise<PerfResult> => (order.push(pkg), { ok: true, metrics: { dec_tps: 50 } });
  const d = { cfg, probe: quiet(), sleep: async () => {}, runPerf };
  await runRounds(d, "C", "T", 2, 0);
  assert.deepEqual(order, ["C", "T", "T", "C"]);
  order.length = 0;
  await runRounds(d, "C", "T", 2, 2);
  assert.deepEqual(order, ["C", "T", "T", "C"], "global round 2 starts champion-first again");
});

test("a hot start is refused before measuring, and a failing perf run stops the rounds with its detail", async () => {
  const hot = await runRounds({ cfg: { ...cfg, thermal: { maxStartC: 60, timeoutS: 10 } }, probe: quiet([90]), sleep: async () => {}, runPerf: async () => ({ ok: true, metrics: {} }) }, "C", "T", 2, 0);
  assert.equal(hot.ok, false);
  const bad = await runRounds({ cfg, probe: quiet(), sleep: async () => {}, runPerf: async () => ({ ok: false, detail: "perf produced no metrics" }) }, "C", "T", 2, 0);
  assert.deepEqual(bad.ok === false && bad.detail, "perf produced no metrics");
});

test("each arm's start temperature is recorded with its round", async () => {
  const d = { cfg, probe: quiet([50, 50, 50, 61, 50, 50, 50, 50]), sleep: async () => {}, runPerf: async (): Promise<PerfResult> => ({ ok: true, metrics: { dec_tps: 1 } }) };
  const r = await runRounds(d, "C", "T", 1, 0);
  assert.equal(r.ok && r.rounds[0].tempChamp !== undefined && r.rounds[0].tempTrial !== undefined, true);
});

test("a diagnostic metric (step time) does not veto a throughput win; a throughput metric still does", () => {
  const cfg = resolveConfig({ measure: { primary: ["dec_tps", "code_tps"] } }, { cwd: "/" });
  // Better drafting: more tokens per step, so each step is longer and decoding is faster (the lab machine's t2).
  const r = (i: number) => ({ champ: { dec_tps: 43 + i * 0.01, code_tps: 46, code_step_ms: 30, pf8k_tps: 2000 }, trial: { dec_tps: 50.7 + i * 0.01, code_tps: 75.4, code_step_ms: 33.7, pf8k_tps: 2000 } });
  const rounds = [0, 1, 2, 3, 4, 5].map(r);
  assert.equal(decide(rounds, cfg).verdict, "better");
  const slowerPrefill = rounds.map((x, i) => ({ ...x, trial: { ...x.trial, pf8k_tps: 1700 + i } }));
  assert.equal(decide(slowerPrefill, cfg).verdict, "worse", "a clearly worse throughput metric still rejects, primary or not");
});

test("focusAnyWin: in a focus trial one resolved focus-primary win decides; an unresolved other primary is not a loss (t83)", async () => {
  const { focusMeasureCfg } = await import("../lib/trial.ts");
  const base = resolveConfig({ noiseFloorPct: 0.5, measure: { focusPrimary: { long: ["dec32k_tps", "dec64k_tps"] } } }, { cwd: "/" });
  // dec64k +3% every pair (resolved); dec32k swings +-4% (unresolved).
  const rounds: Round[] = [0, 1, 2, 3, 4, 5].map((i) => ({ champ: { dec32k_tps: 20, dec64k_tps: 15 + i * 0.01 }, trial: { dec32k_tps: i % 2 ? 20.8 : 19.3, dec64k_tps: 15.45 + i * 0.01 } }));
  const d = decide(rounds, focusMeasureCfg(base, "long"));
  assert.equal(d.verdict, "better");
  assert.match(d.reason, /^dec64k_tps \+(2\.9|3\.0)\d% .*; dec32k_tps unresolved/);
  const off = resolveConfig({ noiseFloorPct: 0.5, measure: { focusAnyWin: false, focusPrimary: { long: ["dec32k_tps", "dec64k_tps"] } } }, { cwd: "/" });
  assert.equal(decide(rounds, focusMeasureCfg(off, "long")).verdict, "inconclusive", "off: every primary must resolve");
  // Not a focus trial: the default primary metrics must all resolve, as before.
  const plain = resolveConfig({ noiseFloorPct: 0.5, measure: { primary: ["dec32k_tps", "dec64k_tps"] } }, { cwd: "/" });
  assert.equal(decide(rounds, plain).verdict, "inconclusive");
  // A resolved loss on the other primary still rejects.
  const lost = rounds.map((r) => ({ ...r, trial: { ...r.trial, dec32k_tps: 18 } }));
  assert.equal(decide(lost, focusMeasureCfg(base, "long")).verdict, "worse");
});

test("measure.tradeoff: a resolved win buys small resolved losses (each < maxLossPct, gain >= ratio x loss); otherwise worse", async () => {
  const { clearWin } = await import("../lib/fasttrack.ts");
  const mk = (tradeoff?: { ratio: number; maxLossPct: number }) => resolveConfig({ noiseFloorPct: 0.3, fastTrack: { enabled: true }, measure: { primary: ["dec64k_tps"], ...(tradeoff ? { tradeoff } : {}) } }, { cwd: "/" });
  // t94: dec64k +3.55%, pf32k -0.68%, both resolved.
  const rounds = (g: number, l: number): Round[] => [0, 1, 2, 3, 4, 5].map((i) => ({ champ: { dec64k_tps: 15, pf32k_tps: 2000 }, trial: { dec64k_tps: 15 * (1 + g / 100) + i * 0.001, pf32k_tps: 2000 * (1 - l / 100) + i * 0.01 } }));
  assert.equal(decide(rounds(3.55, 0.68), mk()).verdict, "worse", "unset: any resolved loss rejects");
  const d = decide(rounds(3.55, 0.68), mk({ ratio: 3, maxLossPct: 1 }));
  assert.equal(d.verdict, "better");
  assert.match(d.reason, /^trade: dec64k_tps \+3\.5\d% .* for pf32k_tps -0\.6\d% /);
  assert.equal(d.trade?.losses[0].metric, "pf32k_tps");
  assert.equal(clearWin(d, mk({ ratio: 3, maxLossPct: 1 }), {}), undefined, "a trade is never fast-tracked");
  assert.equal(decide(rounds(3.55, 1.2), mk({ ratio: 3, maxLossPct: 1 })).verdict, "worse", "a loss over maxLossPct");
  assert.equal(decide(rounds(1.5, 0.68), mk({ ratio: 3, maxLossPct: 1 })).verdict, "worse", "gain under 3x the loss");
  const noWin = [0, 1, 2, 3, 4, 5].map((i) => ({ champ: { dec64k_tps: 15, pf32k_tps: 2000 }, trial: { dec64k_tps: 15 + i * 0.001, pf32k_tps: 1986 + i * 0.01 } }));
  assert.equal(decide(noWin, mk({ ratio: 3, maxLossPct: 1 })).verdict, "worse", "no resolved win: nothing to trade");
});

test("measure.approvedTrades (user, 2026-11-28, qwen36 q11): a trial setting SPEC_CTX_MAX may trade long prefill for dec32k within the approved bounds; nothing else is relaxed", async () => {
  const { approvedTradeCfg } = await import("../lib/trial.ts");
  const Q11 = { name: "q11 long-context drafting (SPEC_CTX_MAX)", env: "^SPEC_CTX_MAX$", gains: { dec32k_tps: 20 }, losses: { pf32k_tps: 2.5, pf64k_tps: 1.5 } };
  const cfg = resolveConfig({ noiseFloorPct: 0.3, measure: { primary: ["dec32k_tps"], tradeoff: { ratio: 3, maxLossPct: 1 }, approvedTrades: [Q11] } } as any, { cwd: "/" });
  // t34: dec32k +33.2%, pf32k -1.73%, pf64k -0.76%; dec_tps (another throughput metric) as given.
  const rounds = (o: { dec32k?: number; pf32k?: number; pf64k?: number; dec?: number } = {}): Round[] =>
    [0, 1, 2, 3, 4, 5].map((i) => ({
      champ: { dec32k_tps: 44, pf32k_tps: 2100, pf64k_tps: 1700, dec_tps: 110 },
      trial: { dec32k_tps: 44 * (1 + (o.dec32k ?? 33.2) / 100) + i * 0.001, pf32k_tps: 2100 * (1 - (o.pf32k ?? 1.73) / 100) + i * 0.01, pf64k_tps: 1700 * (1 - (o.pf64k ?? 0.76) / 100) + i * 0.01, dec_tps: 110 * (1 - (o.dec ?? 0) / 100) + i * 0.001 },
    }));
  const knob = { set: { SPEC_CTX_MAX: "36000" } };
  assert.equal(decide(rounds(), cfg).verdict, "worse", "without the knob: measure.tradeoff alone (pf32k -1.73% > 1%) rejects, as t34 was");
  const d = decide(rounds(), approvedTradeCfg(cfg, knob));
  assert.equal(d.verdict, "better");
  assert.equal(d.trade?.approved, Q11.name);
  assert.match(d.reason, /^approved trade q11 long-context drafting \(SPEC_CTX_MAX\): dec32k_tps \+33\.\d+% .* for pf32k_tps -1\.7\d% .*, pf64k_tps -0\.7\d% /);
  assert.equal(approvedTradeCfg(cfg, { set: { GDN_WY: "1" } }).measure.approvedTrade, undefined, "another knob: no approved trade");
  assert.equal(decide(rounds(), approvedTradeCfg(cfg, { set: { GDN_WY: "1" } })).verdict, "worse");
  assert.equal(decide(rounds({ pf32k: 3 }), approvedTradeCfg(cfg, knob)).verdict, "worse", "pf32k beyond -2.5%");
  assert.equal(decide(rounds({ pf64k: 2 }), approvedTradeCfg(cfg, knob)).verdict, "worse", "pf64k beyond -1.5%");
  assert.equal(decide(rounds({ dec32k: 15 }), approvedTradeCfg(cfg, knob)).verdict, "worse", "dec32k under +20%");
  assert.equal(decide(rounds({ dec: 1.5 }), approvedTradeCfg(cfg, knob)).verdict, "worse", "another metric's loss is judged as usual (over measure.tradeoff's 1%)");
  assert.equal(decide(rounds({ dec: 0.5 }), approvedTradeCfg(cfg, knob)).verdict, "better", "a small other loss passes measure.tradeoff as usual (gain >= 3x)");
  const strict = resolveConfig({ noiseFloorPct: 0.3, measure: { primary: ["dec32k_tps"], approvedTrades: [Q11] } } as any, { cwd: "/" });
  assert.equal(decide(rounds({ dec: 0.5 }), approvedTradeCfg(strict, knob)).verdict, "worse", "without measure.tradeoff no other loss is allowed");
  assert.equal(decide(rounds({ dec: 0 }), approvedTradeCfg(strict, knob)).verdict, "better");
});
