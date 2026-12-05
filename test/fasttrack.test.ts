// Fast-track (lib/fasttrack.ts): the clear-win test, interim stops, the record of a fast-track keep, and its release.
//
//   node --test test/fasttrack.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { releaseAllowed } from "../lib/autorelease.ts";
import { resolveConfig } from "../lib/config.ts";
import { clearWin, lookConfidence } from "../lib/fasttrack.ts";
import { type Round, decide } from "../lib/measure.ts";

const rounds = (gainPct: number, spread: number[], key = "dec_tps"): Round[] => spread.map((n) => ({ champ: { [key]: 50 }, trial: { [key]: 50 * (1 + (gainPct + n) / 100) } }));

test("a clear win: lower bound >= max(minLowerPct, floorMult x floor), off unless enabled", () => {
  const on = resolveConfig({ fastTrack: { enabled: true }, noiseFloorPct: 0.5, measure: { primary: ["dec_tps"] } }, { cwd: "/" });
  const r = rounds(3, [0.2, -0.2, 0.1, -0.1, 0.15, -0.15]);
  const d = decide(r, on, 0.95, {});
  const w = clearWin(d, on, {});
  assert.equal(w?.metric, "dec_tps");
  assert.equal(w?.thresholdPct, 1.5, "3 x the 0.5% floor beats the 1% minimum");
  assert.equal(clearWin(d, on, { dec_tps: 1.2 }), undefined, "3 x a 1.2% floor is 3.6%: a +3% win is not clear");
  assert.equal(clearWin(d, resolveConfig({ noiseFloorPct: 0.5, measure: { primary: ["dec_tps"] } }, { cwd: "/" }), {}), undefined, "off by default");
  assert.equal(clearWin(decide(rounds(0.8, [0.05, -0.05, 0.02, -0.02]), on, 0.95, {}), on, { dec_tps: 0.1 }), undefined, "under the 1% minimum");
  assert.equal(lookConfidence(3), 0.99);
  assert.equal(lookConfidence(6), 0.95);
});

test("autoRelease: a fast-track champion is released without waiting minHours; focus primaries count toward the gain", () => {
  const cfg = resolveConfig({ measure: { primary: ["dec_tps"], focusPrimary: { long: ["dec64k_tps"] } }, autoRelease: { enabled: true, minHours: 3, minGainPct: 1 } }, { cwd: "/" });
  const last = { label: "t68", ts: new Date().toISOString(), metrics: { dec_tps: 50, dec64k_tps: 20 } };
  assert.equal(releaseAllowed(cfg, { label: "t94", metrics: { dec_tps: 50, dec64k_tps: 20.1 } }, last, Date.now()).ok, false);
  assert.match(releaseAllowed(cfg, { label: "t94", metrics: { dec_tps: 50, dec64k_tps: 20.1 }, fastTrack: { metric: "dec64k_tps", lowPct: 1.8 } }, last, Date.now()).why, /^fast-track: dec64k_tps/);
  assert.match(releaseAllowed(cfg, { label: "t94", metrics: { dec_tps: 50, dec64k_tps: 20.5 } }, last, Date.now()).why, /^dec64k_tps \+2\.50%/);
});
