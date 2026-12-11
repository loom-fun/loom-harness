// loom_submit's verdict between looks (lib/submitrun.ts judgeLook): keep needs every primary metric better; only a
// confident regression (the interval's best end beyond keep.maxRegressPct) vetoes; a metric missing from a pair is
// ignored for that pair; anything open continues to the next look. Pure.
//
//   node --test test/submit-verdict.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import type { Round } from "../lib/measure.ts";
import { parseRecipe } from "../lib/recipe.ts";
import { judgeLook } from "../lib/submitrun.ts";

const cfg = resolveConfig({ workspace: "/w", submit: { recipes: { default: { bench: { cmd: "b", primary: ["tok_s"], lowerIsBetter: ["lat_ms"] }, keep: { noiseFloorPct: 0.5, maxRegressPct: 2 } } } } }, { cwd: "/w" });
const recipe = (parseRecipe(cfg) as any).recipe;

/** Rounds with the candidate's tok_s up `gain` % (+ jitter) and `other` metrics as given per pair. */
const rounds = (gains: number[], other: (i: number) => { c: Record<string, number>; t: Record<string, number> } = () => ({ c: {}, t: {} })): Round[] =>
  gains.map((g, i) => ({ champ: { tok_s: 100, ...other(i).c }, trial: { tok_s: 100 * (1 + g / 100), ...other(i).t } }));

test("a clear win keeps at the first look; a clear loss rejects; flat is noise; open continues, then is inconclusive at the last", () => {
  assert.equal(judgeLook(rounds([3, 3.1, 2.9]), cfg, recipe, {}, false).state, "keep");
  assert.equal(judgeLook(rounds([-3, -3.1, -2.9]), cfg, recipe, {}, false).state, "worse");
  assert.equal(judgeLook(rounds([0.01, -0.01, 0.0]), cfg, recipe, {}, false).state, "noise");
  assert.equal(judgeLook(rounds([4, -3, 1]), cfg, recipe, {}, false).state, "continue");
  assert.equal(judgeLook(rounds([4, -3, 1]), cfg, recipe, {}, true).state, "inconclusive");
  assert.equal(judgeLook(rounds([3, 3]), cfg, recipe, {}, false).state, "continue", "fewer than 3 pairs never decides");
});

test("maxRegressPct vetoes only a confident regression, never one noisy row", () => {
  // lat_ms (lower is better) on one noisy pair: +12% then -1%, +1%: its interval spans zero widely -> no veto.
  const noisy = rounds([3, 3.1, 2.9], (i) => ({ c: { lat_ms: 10 }, t: { lat_ms: [11.2, 9.9, 10.1][i] } }));
  const j = judgeLook(noisy, cfg, recipe, {}, false);
  assert.equal(j.state, "keep", j.why);
  // Every pair 4-5% slower on lat_ms: the interval's best end is still worse than 2% -> veto.
  const sure = rounds([3, 3.1, 2.9], (i) => ({ c: { lat_ms: 10 }, t: { lat_ms: [10.45, 10.5, 10.48][i] } }));
  const v = judgeLook(sure, cfg, recipe, {}, false);
  assert.equal(v.state, "regress");
  assert.match(v.why, /^lat_ms down \+4\.\d\d% .*confidently more than keep\.maxRegressPct 2%/);
});

test("a metric missing from a pair is ignored for that pair, not a failure", () => {
  const r = rounds([3, 3.1, 2.9, 3.05], (i) => (i === 1 ? { c: { lat_ms: 10 }, t: {} } : { c: { lat_ms: 10 }, t: { lat_ms: 10 } }));
  const j = judgeLook(r, cfg, recipe, {}, false);
  assert.equal(j.state, "keep", j.why);
  assert.equal(j.decided.comparisons.lat_ms.pairs, 3);
  assert.equal(j.decided.comparisons.tok_s.pairs, 4);
});

test("a gain the machine cannot resolve (calibrated floor above keep.noiseFloorPct) is not a reject: more pairs, then the agent", () => {
  const floors = { tok_s: 4.5 };
  // An interval wider than the floor is open anyway; one inside the floor with the estimate up is the case here.
  assert.equal(judgeLook(rounds([5.5, -1.2, 2.1]), cfg, recipe, floors, true).state, "inconclusive");
  const up2 = rounds([2.0, 2.5, 1.8]);
  assert.equal(judgeLook(up2, cfg, recipe, floors, false).state, "continue");
  const j = judgeLook(up2, cfg, recipe, floors, true);
  assert.equal(j.state, "inconclusive");
  assert.match(j.why, /^not resolvable on this machine: tok_s \+2\.\d\d% .* inside its 4\.5% floor/);
  // No sign of a gain (estimate down): still a reject as noise; the uncalibrated floor rule is unchanged.
  assert.equal(judgeLook(rounds([-1.5, 1.0, -1.2]), cfg, recipe, floors, true).state, "noise");
  assert.equal(judgeLook(rounds([0.01, -0.01, 0.0]), cfg, recipe, {}, true).state, "noise");
});
