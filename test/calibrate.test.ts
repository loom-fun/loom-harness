// A/A calibration: resolvable effect per metric, floors for trials, keyed by device, used by loom_try.
//
//   node --test test/calibrate.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { computeCalibration, deviceKey, floorsFrom, formatCalibration, readCalibration, runCalibration, writeCalibration } from "../lib/calibrate.ts";
import { resolveConfig } from "../lib/config.ts";
import type { Probe } from "../lib/gpu.ts";
import { type PerfResult, type Round, decide } from "../lib/measure.ts";
import { mulberry32 } from "../lib/stats.ts";
import { tmp } from "./helpers.ts";

const cfg = resolveConfig({ noiseFloorPct: 1 }, { cwd: "/" });

/** A/A rounds with about `jitterPct` of pair-to-pair noise. */
const aa = (n: number, jitterPct: number, seed = 3): Round[] => {
  const r = mulberry32(seed);
  return Array.from({ length: n }, () => ({ champ: { dec_tps: 52.6 * (1 + ((r() - 0.5) * jitterPct) / 100) }, trial: { dec_tps: 52.6 * (1 + ((r() - 0.5) * jitterPct) / 100) }, tempChamp: 50, tempTrial: 50 }));
};

test("calibration gives the resolvable effect at each look, shrinking with more pairs", () => {
  const c = computeCalibration(aa(10, 6), [3, 6, 10], "lab|win32|sdk=0.2.0", "t", 8);
  const h = c.metrics.dec_tps.halfWidthPct;
  assert.ok(h["3"] > h["6"] && h["6"] > h["10"], JSON.stringify(h));
  assert.ok(Math.abs(c.metrics.dec_tps.meanPct) < 2, "an A/A should centre near zero");
  assert.equal(c.pairs, 10);
});

test("trial floors are the larger of the configured floor and the calibrated half-width at the last look", () => {
  const noisy = computeCalibration(aa(10, 8), [3, 6, 10], "d", "t", 8);
  const quiet = computeCalibration(aa(10, 0.4), [3, 6, 10], "d", "t", 8);
  assert.ok(floorsFrom(noisy, cfg).dec_tps > 1);
  assert.equal(floorsFrom(quiet, cfg).dec_tps, 1, "a quiet machine keeps the configured 1%");
  assert.deepEqual(floorsFrom(undefined, cfg), {});
});

test("with the calibrated floor, a tiny A/A difference at 10 pairs is noise instead of inconclusive", () => {
  const rounds = aa(10, 5, 11);
  const cal = computeCalibration(aa(10, 5, 12), [3, 6, 10], "d", "t", 8);
  assert.equal(decide(rounds, cfg).verdict, "inconclusive", "with the 1% floor the machine cannot decide");
  assert.equal(decide(rounds, cfg, 0.95, floorsFrom(cal, cfg)).verdict, "noise");
});

test("calibrations are stored per device and read back by key", () => {
  const dir = tmp("cal-");
  const c = computeCalibration(aa(6, 3), [3, 6, 10], deviceKey("0.2.0", "lab-15", "win32"), "2026-11-23", 8);
  writeCalibration(dir, c);
  assert.equal(readCalibration(dir, "lab-15|win32|sdk=0.2.0")?.pairs, 6);
  assert.equal(readCalibration(dir, "lab-15|win32|sdk=0.3.0"), undefined, "a new SDK needs a new calibration");
  assert.match(formatCalibration(c, cfg), /dec_tps: resolvable ±[\d.]+% at 3 pairs, ±[\d.]+% at 6 pairs, ±[\d.]+% at 10 pairs/);
});

test("runCalibration measures the same package in both arms, interleaved", async () => {
  const seen: string[] = [];
  const probe: Probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 1e11 };
  const r = await runCalibration({ cfg, probe, sleep: async () => {}, runPerf: async (p): Promise<PerfResult> => (seen.push(p), { ok: true, metrics: { dec_tps: 52 + seen.length * 0.01 } }) }, cfg, "/pkgs/champ", 4, "d");
  assert.ok(r.ok);
  assert.deepEqual([...new Set(seen)], ["/pkgs/champ"]);
  assert.equal(seen.length, 8);
});

test("a calibration measures an outlier round again, like a trial would, and keeps the original for diagnosis", async () => {
  let n = 0;
  const probe: Probe = { procs: async () => [], busy: () => [1], tempC: () => undefined, exists: () => false, memAvailableBytes: () => 1e11 };
  // The 4th run (round 2, arm 2) is 4.8% slow, once.
  const runPerf = async (): Promise<PerfResult> => ({ ok: true, metrics: { dec_tps: ++n === 4 ? 49.5 : 52 } });
  const r = await runCalibration({ cfg, probe, sleep: async () => {}, runPerf }, cfg, "/pkgs/champ", 4, "d");
  assert.ok(r.ok);
  assert.equal(n, 10, "4 pairs plus 1 measured again");
  assert.equal(r.cal.replaced?.length, 1);
  assert.equal(r.cal.metrics.dec_tps.sdLog, 0, "the slow run does not widen the floor");
});
