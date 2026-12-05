// Measured ceilings (lib/ceilings.ts): a kernel measured near its hardware ceiling is closed in the ranking and the
// opportunity map uses the measurement instead of the profile's estimate. Also: kernel time above wall time.
//
//   node --test test/ceilings.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { rankCandidates } from "../lib/creativity.ts";
import { Ledger } from "../lib/ledger.ts";
import { opportunityMap } from "../lib/opportunity.ts";
import { analyzeProfile, formatAnalysis } from "../lib/profile.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

function world() {
  const ws = tmp();
  const cfg = resolveConfig({ workspace: ws, leads: { ownIdeasFirst: 0 } }, { cwd: ws });
  const ledger = new Ledger(path.join(cfg.stateDir, "experiments.jsonl"));
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 46 }, ts: "x" };
  });
  // MoE down at 30% of GPU time, bandwidth unknown to the profile: the ranking and the map assume a 50% gap.
  ledger.append({ kind: "variant", label: "t1", verdict: "baseline", profileFamilies: [{ name: "MoE down", sharePct: 30, kernels: ["g_ink_moe_dn", "g_ink_moe_dn_small"] }, { name: "attention", sharePct: 14, kernels: ["g_attn"] }] });
  return { cfg, ledger };
}

test("a ceiling note needs its target, a percent and the evidence", () => {
  const { ledger } = world();
  assert.throws(() => recordNote(ledger, { kind: "ceiling", text: "moe dn is saturated", target: "g_ink_moe_dn" }), /needs `target`.*`ceilingPct`.*`evidence`/);
  const e = recordNote(ledger, { kind: "ceiling", text: "moe dn streams weights at the DRAM ceiling", target: "g_ink_moe_dn", ceilingPct: 99.6, evidence: "microbench 239.0 of 240 GB/s" });
  assert.equal(e.ceilingPct, 99.6);
});

test("a family whose largest kernel is measured at 95% or more of its ceiling is closed in the ranking; below, it is scored by the measurement", () => {
  const { cfg, ledger } = world();
  recordNote(ledger, { kind: "idea", text: "wider rows for moe down", target: "g_ink_moe_dn" });
  const before = rankCandidates(cfg.stateDir, ledger, cfg, "t1").find((c) => c.hotspot === "g_ink_moe_dn")!;
  assert.equal(before.masked, undefined);
  assert.match(before.why, /gap 50%/, "the profile knows nothing: half counted");
  recordNote(ledger, { kind: "ceiling", text: "at the DRAM ceiling", target: "g_ink_moe_dn", ceilingPct: 99.6, evidence: "239.0 of 240 GB/s" });
  const after = rankCandidates(cfg.stateDir, ledger, cfg, "t1").find((c) => c.hotspot === "g_ink_moe_dn")!;
  assert.match(after.masked!, /closed: measured at 99\.6% of its hardware ceiling/);
  recordNote(ledger, { kind: "ceiling", text: "remeasured", target: "g_ink_moe_dn", ceilingPct: 90, evidence: "216 of 240 GB/s" });
  const now = rankCandidates(cfg.stateDir, ledger, cfg, "t1").find((c) => c.hotspot === "g_ink_moe_dn")!;
  assert.equal(now.masked, undefined, "90% measured is open (the 85% estimate rule is for profile estimates)");
  assert.match(now.why, /gap 10%/, "the latest measurement decides");
  recordNote(ledger, { kind: "ceiling", text: "small variant only", target: "g_ink_moe_dn_small", ceilingPct: 99, evidence: "x" });
  assert.match(rankCandidates(cfg.stateDir, ledger, cfg, "t1").find((c) => c.hotspot === "g_ink_moe_dn")!.why, /gap 10%/, "a smaller kernel does not speak for the family");
});

test("the opportunity map's kernel bound uses the measured ceiling", () => {
  const { cfg, ledger } = world();
  const est = opportunityMap(cfg, ledger).find((o) => o.target === "MoE down")!;
  recordNote(ledger, { kind: "ceiling", text: "at the ceiling", target: "MoE down", ceilingPct: 99.6, evidence: "x" });
  const meas = opportunityMap(cfg, ledger).find((o) => o.target === "MoE down")!;
  assert.ok(est.boundPct > 15 && meas.boundPct < 0.2, `${est.boundPct} -> ${meas.boundPct}`);
  assert.match(meas.why, /at 100% of its measured ceiling/);
});

test("more kernel time than wall time reports the overhead as unknown, not as zero", () => {
  const p = { totalMs: 1453, kernels: [{ name: "g_k", count: 100, totalMs: 1453 }], runs: 1 };
  const a = analyzeProfile(p as any, { scenario: "dec", requests: 1, prompt_tokens: 10, completion_tokens: 72, steps: 40, wall_ms: 1350 });
  assert.equal(a.overheadPct, undefined);
  assert.match(formatAnalysis(a), /^profile dec: GPU busy 1453 ms in 1350 ms of requests \(more kernel time than wall time: the warm-up's kernels are counted, or kernels overlapped; overhead unknown\)/);
});
