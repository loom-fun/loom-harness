// The opportunity map: upper bounds per class of lever from the champion's measurements.
//
//   node --test test/opportunity.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { Ledger } from "../lib/ledger.ts";
import { boundFor, opportunityMap, tokensPerStep } from "../lib/opportunity.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

test("tokens per verify step follow the geometric acceptance model", () => {
  assert.equal(tokensPerStep(0, 3), 1);
  assert.equal(tokensPerStep(1, 3), 4);
  assert.equal(tokensPerStep(0.5, 3).toFixed(3), "1.875");
});

test("the map ranks levers by their bound: acceptance, kernels by share x roofline gap, overhead, prefill vs target", () => {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws }, { cwd: ws });
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 49.2, dec_acc: 0.17, pf8k_tps: 1930 }, ts: "x" } as any;
    s.targets = { pf8k_tps: 2209, dec_acc: 0.5 };
  });
  new Ledger(cfg.ledgerPath).append({ kind: "variant", label: "t1", verdict: "baseline", profileOverheadPct: 20, profileFamilies: [{ name: "MoE", sharePct: 40, bwPct: 60, kernels: ["g_moe"] }, { name: "head", sharePct: 20, kernels: ["g_head"] }] });
  const map = opportunityMap(cfg, new Ledger(cfg.ledgerPath));
  // Top-level levers (acceptance's named sub-levers are tested in levergoals.test.ts).
  assert.deepEqual(map.filter((o) => !o.parent).map((o) => [o.lever, o.target, Math.round(o.boundPct)]), [
    ["acceptance", "dec_acc", 56],
    ["overhead", "host and launch", 25],
    ["kernel", "MoE", 19],
    ["prefill", "pf8k_tps", 14],
    ["kernel", "head", 11],
  ]);
  assert.equal(Math.round(boundFor(map, "kernel", "MoE")!), 19);
  assert.equal(boundFor(map, "acceptance"), map[0].boundPct);
});

test("a prefill profile's families are bounded in the prefill metric and named apart; decode ceilings do not apply to them", () => {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws }, { cwd: ws });
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t33", hash: "h", metrics: { dec_tps: 51, pf8k_tps: 1960 }, ts: "x" } as any;
  });
  const l = new Ledger(cfg.ledgerPath);
  l.append({ kind: "variant", label: "t27", focus: "decode", profileFamilies: [{ name: "MoE", sharePct: 52, kernels: ["g_moe"] }] } as any);
  l.append({ kind: "note", noteKind: "ceiling", text: "MoE at 98% of DRAM", target: "MoE", ceilingPct: 98 } as any);
  l.append({ kind: "variant", label: "t33", focus: "prefill", profileFamilies: [{ name: "MoE", sharePct: 48, kernels: ["g_moe"] }, { name: "prefill GEMM", sharePct: 19, kernels: ["g_gemm"] }] } as any);
  const k = opportunityMap(cfg, new Ledger(cfg.ledgerPath)).filter((o) => o.lever === "kernel");
  const by = Object.fromEntries(k.map((o) => [o.target, o]));
  assert.equal(by["prefill GEMM (prefill)"].metric, "pf8k_tps");
  assert.equal(Math.round(by["prefill GEMM (prefill)"].boundPct), 10);
  assert.match(by["prefill GEMM (prefill)"].why, /19% of prefill GPU time/);
  assert.equal(by["MoE (prefill)"].metric, "pf8k_tps");
  assert.ok(by["MoE (prefill)"].boundPct > 30, "the decode bandwidth ceiling does not close the prefill family");
  assert.equal(by["MoE"].metric, "dec_tps");
  assert.ok(by["MoE"].boundPct < 2, "the decode family keeps its measured ceiling");
  assert.ok(!k.some((o) => o.target === "prefill GEMM" && o.metric === "dec_tps"));
});
