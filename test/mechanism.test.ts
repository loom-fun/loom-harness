// Did the change engage and stay exact (lib/mechanism.ts)? The cases from the Inkling run: t3 lost acceptance while
// billed as lossless, t12's mechanism never switched on. No GPU: rounds and profiles are written out.
//
//   node --test test/mechanism.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { judgeMechanism, parsePrediction, type ProfileSide } from "../lib/mechanism.ts";
import type { Round } from "../lib/measure.ts";

const rounds = (champ: Record<string, number>, trial: Record<string, number>, n = 3): Round[] => Array.from({ length: n }, () => ({ champ: { ...champ }, trial: { ...trial } }));
const side = (dispatchesPerStep: number, families: Array<[string, number]>, kernels: Array<[string, number]>): ProfileSide => ({
  analysis: { scenario: "dec", busyMs: 100, steps: 10, msPerStep: 10, dispatchesPerStep, families: families.map(([name, msPerStep]) => ({ name, ms: msPerStep * 10, msPerStep, sharePct: 10, dispatches: 1, kernels: [] })), runs: 1 },
  kernels: kernels.map(([name, totalMs]) => ({ name, count: totalMs > 0 ? 10 : 0, totalMs })),
});

test("acceptance that moves without a prediction opens the verdict: not bit-identical (t3)", () => {
  const r = judgeMechanism({ rounds: rounds({ dec_tps: 46, code_acc: 0.56, dec_acc: 0.17 }, { dec_tps: 46.5, code_acc: 0.43, dec_acc: 0.17 }), shiftPct: 8 });
  assert.match(r.lines[0], /^not bit-identical: code_acc 0\.56->0\.43/);
  assert.equal(r.exact, false);
  const same = judgeMechanism({ rounds: rounds({ code_acc: 0.56 }, { code_acc: 0.56 }), shiftPct: 8 });
  assert.deepEqual(same.lines, []);
  assert.equal(same.exact, true);
});

test("a predicted acceptance gain that does not move: did not engage (t12); one that moves: confirmed, and is not an exactness failure", () => {
  const off = judgeMechanism({ predict: [{ probe: "dec_acc", expect: "up" }], rounds: rounds({ dec_acc: 0.17 }, { dec_acc: 0.17 }), shiftPct: 8 });
  assert.match(off.lines[0], /^did not engage: dec_acc 0\.17 -> 0\.17 \(\+0\.0%, predicted up\)/);
  assert.equal(off.engaged, false);
  const on = judgeMechanism({ predict: [{ probe: "dec_acc", expect: "up", pct: 40 }], rounds: rounds({ dec_acc: 0.17 }, { dec_acc: 0.24 }), shiftPct: 8 });
  assert.deepEqual(on.lines, ["mechanism confirmed: dec_acc 0.17 -> 0.24 (+41.2%, predicted up 40%)"]);
  assert.equal(on.exact, true, "a predicted acceptance change is the mechanism, not a broken exactness");
});

test("profile probes: dispatches per step and a family's time, confirmed or falsified; expected kernels that never ran", () => {
  const champ = side(1121, [["MoE gate/up", 2.5]], [["g_ink_mix_q3", 5], ["g_old", 3]]);
  const cand = side(505, [["MoE gate/up", 2.9]], [["g_ink_mix_q3", 5]]);
  const r = judgeMechanism({
    predict: [{ probe: "dispatches", expect: "down" }, { probe: "family:MoE gate/up", expect: "down" }, { probe: "kernel:g_old", expect: "down" }],
    dispatched: ["g_ink_mix_fused"],
    rounds: [],
    cand,
    champ,
    shiftPct: 8,
  });
  assert.deepEqual(r.lines, [
    "did not engage: g_ink_mix_fused never dispatched in the candidate's profile",
    "mechanism confirmed: dispatches 1121 -> 505 (-55.0%, predicted down)",
    "mechanism falsified: family:MoE gate/up 2.5 -> 2.9 (+16.0%, predicted down)",
    "mechanism confirmed: kernel:g_old 0.3 -> 0 (-100.0%, predicted down)",
  ]);
  assert.equal(r.engaged, false);
});

test("a profile probe below the profile's noise did not engage; a probe with no profile says so", () => {
  const champ = side(500, [["attention", 1.0]], []);
  const cand = side(500, [["attention", 0.97]], []);
  assert.match(judgeMechanism({ predict: [{ probe: "family:attention", expect: "down" }], rounds: [], cand, champ, shiftPct: 8 }).lines[0], /^did not engage: family:attention 1 -> 0\.97/);
  assert.match(judgeMechanism({ predict: [{ probe: "dispatches", expect: "down" }], rounds: [], shiftPct: 8 }).lines[0], /^dispatches: not measured/);
});

test("predictions from the command line", () => {
  assert.deepEqual(parsePrediction("dec_acc:up"), { probe: "dec_acc", expect: "up" });
  assert.deepEqual(parsePrediction("family:MoE gate/up:down:10"), { probe: "family:MoE gate/up", expect: "down", pct: 10 });
  assert.equal(parsePrediction("dec_acc:sideways"), undefined);
});
