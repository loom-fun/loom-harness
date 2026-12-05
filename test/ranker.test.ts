// The ranker: forecasts per candidate, scored by the harness against the opportunity map, checked against outcomes.
//
//   node --test test/ranker.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { rankCandidates } from "../lib/creativity.ts";
import { addLeads } from "../lib/leads.ts";
import { Ledger } from "../lib/ledger.ts";
import { calibration, expectedPct, forecastScore, forecastTrust, inferLever, latestForecasts, leverBonus, storeForecasts } from "../lib/ranker.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

function world() {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws, leads: { ownIdeasFirst: 0 } }, { cwd: ws });
  const ledger = new Ledger(path.join(cfg.stateDir, "experiments.jsonl"));
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 49, dec_acc: 0.17 }, ts: "x" } as any;
    s.targets = { dec_acc: 0.5 };
  });
  ledger.append({ kind: "variant", label: "t1", verdict: "baseline", profileFamilies: [{ name: "MoE", sharePct: 40, bwPct: 80, kernels: ["g_moe"] }] });
  return { cfg, ledger, dir: cfg.stateDir };
}
const bins = (b: number[]) => JSON.stringify(b);

test("forecasts are validated: known candidates only, six probabilities summing to 1", () => {
  const w = world();
  const ans = `Here: {"forecasts": [
    {"id": "a", "lever": "acceptance", "metric": "dec_tps", "bins": ${bins([0.1, 0.1, 0.1, 0.2, 0.3, 0.2])}, "p": 0.6, "trials": 3, "why": "shared draws"},
    {"id": "b", "bins": [0.5, 0.5], "p": 0.5},
    {"id": "zzz", "bins": ${bins([0, 1, 0, 0, 0, 0])}}]}`;
  const r = storeForecasts(w.dir, ans, new Set(["a", "b"]));
  assert.deepEqual(r.stored, ["a"]);
  assert.equal(r.refused.length, 2);
  const f = latestForecasts(w.dir).get("a")!;
  assert.equal(expectedPct(f).toFixed(1), "16.9");
});

test("a forecast above its lever's bound is capped; score = E[gain] x P / trials, plus the exploration bonus", () => {
  const w = world();
  const f = { ts: "x", id: "k", lever: "kernel" as const, metric: "dec_tps", bins: [0, 0, 0, 0, 0, 1], p: 0.5, trials: 1, why: "big kernel win" };
  const map = [{ lever: "kernel" as const, target: "MoE", metric: "dec_tps", boundPct: 8.7, why: "" }];
  const s = forecastScore(f, map, new Map())!;
  assert.equal(s.score.toFixed(4), (0.087 * 0.5).toFixed(4));
  assert.match(s.why, /capped at the kernel bound 9%/);
  const bonus = leverBonus(w.ledger, w.dir, 0.5);
  assert.ok(bonus.get("acceptance")! > 0, "an untried lever class gets a bonus");
});

test("forecasts reorder the candidates: a forecast drafting lever beats a kernel tweak near its roofline", () => {
  const w = world();
  addLeads(w.dir, [{ id: "moe-tile", title: "MoE tile", idea: "Tile it.", hotspot: "g_moe", credits: [{ url: "https://x/1" }] }]);
  const idea = recordNote(w.ledger, { kind: "idea", text: "couple the drafter's draws to the sampler's" });
  storeForecasts(w.dir, JSON.stringify({ forecasts: [
    { id: "moe-tile", lever: "kernel", metric: "dec_tps", bins: [0.3, 0.5, 0.2, 0, 0, 0], p: 0.7, trials: 2, why: "near roofline" },
    { id: idea.id, lever: "acceptance", metric: "dec_tps", bins: [0.1, 0.1, 0.2, 0.3, 0.2, 0.1], p: 0.5, trials: 3, why: "acceptance 0.17 -> 0.4" },
  ] }), new Set(["moe-tile", idea.id]));
  const order = rankCandidates(w.dir, w.ledger, w.cfg, "t1").map((c) => c.id);
  assert.deepEqual(order, [idea.id, "moe-tile"]);
});

test("calibration: forecasts made before a trial against what it measured, with the misses named", () => {
  const w = world();
  for (const [id, b] of [["a", [0, 1, 0, 0, 0, 0]], ["b", [0, 0, 1, 0, 0, 0]], ["c", [0, 0, 0, 1, 0, 0]]] as const) {
    storeForecasts(w.dir, JSON.stringify({ forecasts: [{ id, lever: "kernel", metric: "dec_tps", bins: b, p: 0.5, trials: 1 }] }), new Set([id]), new Date("2026-11-24T01:00:00Z"));
  }
  const round = (gain: number) => ({ c: { dec_tps: 50 }, t: { dec_tps: 50 * (1 + gain / 100) } });
  w.ledger.append({ kind: "variant", label: "t2", lead: "a", verdict: "noise", rounds: [round(0.5), round(0.5), round(0.5)] } as any);
  w.ledger.append({ kind: "variant", label: "t3", lead: "b", verdict: "better", rounds: [round(3), round(3), round(3)] } as any);
  w.ledger.append({ kind: "variant", label: "t4", ideas: ["c"], verdict: "noise", rounds: [round(0), round(0), round(0)] } as any);
  const c = calibration(w.ledger, w.dir);
  assert.equal(c.n, 3);
  assert.equal(c.rho, -0.5, "the 10% forecast measured nothing: worse than chance here");
  assert.deepEqual(c.misses, ["c (t4): forecast 10.0%, measured 0.0%"]);
});

test("an unattributed trial still counts toward its lever class, from what it touched", () => {
  assert.equal(inferLever({ focus: "pf8k", kernels: ["g_moe_ggu"] }), "prefill");
  assert.equal(inferLever({ kernels: ["g_ink_mix_q3", "g_dsp_head_select_commit"] }), "acceptance");
  assert.equal(inferLever({ kernels: ["g_ink_moe_topk"] }), "kernel");
  assert.equal(inferLever({}), undefined);
});

test("forecasts that rank backwards lose weight against the prior, and exploration widens", () => {
  assert.equal(forecastTrust({ n: 0, misses: [] }), 0.7);
  assert.equal(Number(forecastTrust({ n: 4, rho: -0.8, misses: [] }).toFixed(2)), 0.42);
  assert.equal(Number(forecastTrust({ n: 20, rho: -0.8, misses: [] }).toFixed(2)), 0.16);
  assert.equal(Number(forecastTrust({ n: 20, rho: 0.8, misses: [] }).toFixed(2)), 0.78);
});

test("rankPlan: new candidates alone; the whole set only on a champion change or after everyH; nothing when nothing changed", async () => {
  const { rankPlan } = await import("../lib/ranker.ts");
  const r = { everyH: 3, minIntervalMin: 30, maxCandidates: 25 };
  const all = Array.from({ length: 40 }, (_, i) => ({ id: `c${i}` }));
  const forecast = new Set(all.map((c) => c.id));
  const now = 100 * 3_600_000;
  const memo = { lastRankMs: now - 35 * 60_000, lastFullRankMs: now - 60 * 60_000, rankChampion: "t68", rankTried: [] as string[] };
  // Every 30 min with the same 40 candidates, all forecast, same champion: no run (it used to re-rank 25 each time).
  assert.equal(rankPlan(all, forecast, "t68", memo, now, r), undefined);
  // One new candidate: only it is ranked.
  const plus = [...all, { id: "new1" }];
  const p = rankPlan(plus, forecast, "t68", memo, now, r)!;
  assert.deepEqual([p.full, p.cands.map((c) => c.id), p.why], [false, ["new1"], "1 new candidate(s)"]);
  // The ranker would not forecast it: not sent again every 30 min.
  assert.equal(rankPlan(plus, forecast, "t68", { ...memo, rankTried: ["new1"] }, now, r), undefined);
  // A new champion: the whole set (unforecast first), up to maxCandidates.
  const c = rankPlan(plus, forecast, "t69", memo, now, r)!;
  assert.deepEqual([c.full, c.cands.length, c.cands[0].id, c.why], [true, 25, "new1", "the champion is now t69"]);
  // The backstop: everyH since the last full ranking.
  const b = rankPlan(all, forecast, "t68", { ...memo, lastFullRankMs: now - 3.1 * 3_600_000 }, now, r)!;
  assert.deepEqual([b.full, b.why], [true, "3 h since the last full ranking"]);
  // At most every minIntervalMin, whatever changed.
  assert.equal(rankPlan(plus, forecast, "t69", { ...memo, lastRankMs: now - 10 * 60_000 }, now, r), undefined);
});
