// Large levers go first (lib/levergoals.ts): bounds of 5% or more become queue goals, closed only with a measured
// stop reason, and trials forecast below the MDE wait while a goal is open. Acceptance is split into named sub-levers.
//
//   node --test test/levergoals.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { addLeads } from "../lib/leads.ts";
import { Ledger } from "../lib/ledger.ts";
import { coveringItem, prefillParent, syncLeverGoals, underMdeRefusal } from "../lib/levergoals.ts";
import { formatOpportunities, opportunityMap } from "../lib/opportunity.ts";
import { storeForecasts } from "../lib/ranker.ts";
import { updateState } from "../lib/state.ts";
import { addItem, dropItem, finishItem, items, startItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

function world() {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws, noiseFloorPct: 0.5 }, { cwd: ws });
  const ledger = new Ledger(path.join(cfg.stateDir, "experiments.jsonl"));
  updateState(cfg.stateDir, (s) => {
    s.baseline = { label: "t1", metrics: { dec_tps: 46, pf2k_tps: 1861 } };
    s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 46, dec_acc: 0.17, pf2k_tps: 1861 }, ts: "x" };
    s.targets = { dec_acc: 0.5, pf2k_tps: 1900 };
  });
  // MoE at 48% of GPU time and 99% of its bandwidth (bound under 5%); attention at 14%, bandwidth unknown (+7.5%).
  ledger.append({ kind: "variant", label: "t1", verdict: "baseline", profileFamilies: [{ name: "MoE experts", sharePct: 48, bwPct: 99, kernels: ["g_moe_gu"] }, { name: "attention", sharePct: 14, kernels: ["g_attn_split"] }] });
  return { cfg, ledger, dir: cfg.stateDir };
}

test("acceptance is split into named sub-levers, listed under it; block verification is capped at what it was measured to give", () => {
  const w = world();
  const map = opportunityMap(w.cfg, w.ledger);
  const subs = map.filter((o) => o.parent === "dec_acc");
  assert.deepEqual(subs.map((o) => o.target).sort(), ["dec_acc: block verification", "dec_acc: coupled/Gumbel multi-draft", "dec_acc: drafter temperature", "dec_acc: dynamic depth/tree"]);
  assert.equal(subs.find((o) => o.target.endsWith("block verification"))!.boundPct, 8);
  assert.match(formatOpportunities(map), /- acceptance dec_acc: up to \+56% dec_tps .*\n {2}- acceptance dec_acc: (coupled|dynamic|drafter)/);
});

test("bounds of 5% or more become queue goals once, largest first, after every item already queued; a dropped goal stays dropped", () => {
  const w = world();
  addItem(w.dir, "current work");
  addItem(w.dir, "later work");
  startItem(w.dir, "q1");
  const added = syncLeverGoals(w.cfg, w.ledger);
  assert.deepEqual(added.map((g) => g.title), [
    "Lever: dec_acc: coupled/Gumbel multi-draft (acceptance, up to +56% dec_tps)",
    "Lever: dec_acc: dynamic depth/tree (acceptance, up to +56% dec_tps)",
    "Lever: dec_acc: drafter temperature (acceptance, up to +56% dec_tps)",
    "Lever: dec_acc: block verification (acceptance, up to +8% dec_tps)",
    "Lever: attention (kernel, up to +8% dec_tps)",
  ]);
  assert.deepEqual(items(w.dir).map((x) => x.title.slice(0, 22)), ["current work", "later work", ...added.map((g) => g.title.slice(0, 22))]);
  assert.ok(!items(w.dir).some((x) => /Lever: dec_acc \(/.test(x.title)), "the parent's sub-levers are the goals, not the parent");
  assert.ok(!items(w.dir).some((x) => /MoE/.test(x.title)), "a family at its roofline is no lever");
  assert.deepEqual(syncLeverGoals(w.cfg, w.ledger), [], "idempotent");
  dropItem(w.dir, added[4].id);
  assert.deepEqual(syncLeverGoals(w.cfg, w.ledger), [], "a goal the user dropped is not added again");
});

test("a lever goal closes only with a measured stop reason", () => {
  const w = world();
  const [g] = syncLeverGoals(w.cfg, w.ledger);
  assert.throws(() => finishItem(w.dir, g.id, "stopped", "probably not worth it"), /measured stop reason/);
  assert.equal(finishItem(w.dir, g.id, "done", "t14, t16: acceptance 0.17 -> 0.24, +12% dec_tps").status, "done");
});

test("while a goal is open, a trial forecast below the MDE is refused unless it works on an open goal", () => {
  const w = world();
  syncLeverGoals(w.cfg, w.ledger);
  addLeads(w.dir, [{ id: "gumbel", title: "Gumbel drafts", idea: "x", credits: [{ url: "https://x" }], lever: "acceptance" }]);
  const ans = (id: string, lever: string, bins: number[]) => JSON.stringify({ forecasts: [{ id, lever, metric: "dec_tps", bins, p: 0.5, trials: 1, why: "w" }] });
  storeForecasts(w.dir, ans("gumbel", "acceptance", [0.5, 0.5, 0, 0, 0, 0]), new Set(["gumbel"]));
  storeForecasts(w.dir, ans("idea-small", "kernel", [0.5, 0.5, 0, 0, 0, 0]), new Set(["idea-small"]));
  storeForecasts(w.dir, ans("idea-big", "kernel", [0, 0, 1, 0, 0, 0]), new Set(["idea-big"]));
  w.ledger.append({ kind: "note", noteKind: "idea", text: "small", id: "idea-small" } as any);
  // A kernel tweak forecast at +-0.5% against an MDE of 0.5%: refused, naming the open levers.
  assert.match(underMdeRefusal(w.cfg, w.ledger, { lever: "tweak", idea: "idea-small" })!, /forecast \(-0\.50% dec_tps\) is below what a trial here can resolve \(0\.50%\).*Lever: dec_acc/);
  assert.equal(underMdeRefusal(w.cfg, w.ledger, { lever: "big", idea: "idea-big" }), undefined, "above the MDE");
  assert.equal(underMdeRefusal(w.cfg, w.ledger, { lever: "gumbel", lead: "gumbel" }), undefined, "works on an open acceptance goal");
  assert.equal(underMdeRefusal(w.cfg, w.ledger, { lever: "attn", idea: "idea-small", kernels: ["g_attn_split"] }), undefined, "declares a kernel of an open family goal");
  assert.equal(underMdeRefusal(w.cfg, w.ledger, { lever: "fix", idea: "idea-small", fix: true }), undefined, "a fix is never held back");
  assert.equal(underMdeRefusal(w.cfg, w.ledger, { lever: "unforecast" }), undefined, "no forecast, no gate");
  assert.match(underMdeRefusal(w.cfg, w.ledger, { lever: "p", predict: [{ probe: "dec_tps", expect: "up", pct: 0.3 }] })!, /\+0\.30% dec_tps/, "its own predicted gain counts as a forecast");
});

test("with a focus, the MDE gate judges only a forecast on that focus's primaries (AUDIT P3: q12 coop-LDS parked on a dec_tps forecast)", () => {
  const w = world();
  const cfg = { ...w.cfg, measure: { ...w.cfg.measure, focusPrimary: { long: ["dec32k_tps", "dec64k_tps"] } } };
  syncLeverGoals(cfg, w.ledger);
  const ans = JSON.stringify({ forecasts: [{ id: "coop-lds", lever: "kernel", metric: "dec_tps", bins: [0.5, 0.5, 0, 0, 0, 0], p: 0.5, trials: 1, why: "w" }] });
  storeForecasts(w.dir, ans, new Set(["coop-lds"]));
  w.ledger.append({ kind: "note", noteKind: "idea", text: "coop", id: "coop-lds" } as any);
  assert.match(underMdeRefusal(cfg, w.ledger, { lever: "coop", idea: "coop-lds" })!, /dec_tps/, "without a focus the dec forecast gates");
  assert.equal(underMdeRefusal(cfg, w.ledger, { lever: "coop", idea: "coop-lds", focus: "long" }), undefined, "a dec forecast says nothing about focus long");
  assert.match(underMdeRefusal(cfg, w.ledger, { lever: "coop", idea: "coop-lds", focus: "long", predict: [{ probe: "dec64k_tps", expect: "up", pct: 0.2 }] })!, /\+0\.20% dec64k_tps/, "a forecast on a focus metric gates on that metric");
});

test("a lever an open item already works gets no goal: by tag, or by two of the lever's distinctive words in its title", () => {
  const w = world();
  addItem(w.dir, "TOP PRIORITY: coupled Gumbel DSpark proposals at T=1 (raise prose acceptance 0.17 -> >= 0.4)");
  addItem(w.dir, "split-K far kernel", { detail: "[lever kernel:attention]" });   // the tag alone
  addItem(w.dir, "raise draft depth acceptance");   // generic words only: covers nothing
  addItem(w.dir, "dynamic batching for the server");   // one word of "dynamic depth/tree": too loose
  const added = syncLeverGoals(w.cfg, w.ledger).map((g) => g.title);
  assert.ok(!added.some((t) => /coupled\/Gumbel/.test(t)), added.join("\n"));
  assert.ok(!added.some((t) => /Lever: attention/.test(t)), added.join("\n"));
  assert.ok(added.some((t) => /dynamic depth\/tree/.test(t)) && added.some((t) => /drafter temperature/.test(t)), added.join("\n"));
  assert.equal(coveringItem({ lever: "acceptance", target: "dec_acc: coupled/Gumbel multi-draft", parent: "dec_acc" }, [{ id: "q9", title: "coupled DSpark proposals", status: "open" }]), undefined, "one shared word is not enough");
  // Once the covering item is done, the lever gets its goal.
  finishItem(w.dir, "q1", "done", "t17: dec_acc 0.17 -> 0.23");
  assert.deepEqual(syncLeverGoals(w.cfg, w.ledger).map((g) => g.title), ["Lever: dec_acc: coupled/Gumbel multi-draft (acceptance, up to +56% dec_tps)"]);
  assert.equal(coveringItem({ lever: "kernel", target: "attention" }, items(w.dir))?.id, "q2");
});

test("a prefill kernel-family goal is filed under the user's prefill goal, else the prefill lever goal on its metric", () => {
  const w = world();
  addItem(w.dir, "Goal: prefill to the ceiling (user priority)");
  w.ledger.append({ kind: "variant", label: "t1", focus: "prefill", profileFamilies: [{ name: "prefill GEMM", sharePct: 30, kernels: ["g_gemm"] }] } as any);
  const g = syncLeverGoals(w.cfg, w.ledger).find((x) => x.title.startsWith("Lever: prefill GEMM (prefill)"))!;
  assert.match(g.title, /, under q1$/);
  assert.match(g.detail!, /^Part of q1 \(Goal: prefill to the ceiling \(user priority\)\) \[parent q1\]\. /);
  // Without a user prefill item: under the lever goal on the same metric; a decode family is under nothing.
  const pfGoal = { id: "q9", title: "Lever: pf8k_tps (prefill, up to +14% pf8k_tps)", detail: "x [lever-goal prefill:pf8k_tps]", status: "open" as const };
  assert.equal(prefillParent({ lever: "kernel", metric: "pf8k_tps" }, [pfGoal])?.id, "q9");
  assert.equal(prefillParent({ lever: "kernel", metric: "dec_tps" }, [pfGoal, { id: "q1", title: "Goal: prefill", status: "open" }]), undefined);
});
