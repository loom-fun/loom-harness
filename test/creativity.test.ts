// The agent's own ideas and others' leads: the record by source, ranking by expected gain, the lead streak, the
// concrete stuck rule, closing a hot spot, novelty, and the pre-registered policy review.
//
//   node --test test/creativity.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { diffSignature, formatCandidates, formatSources, ideasFor, leadLocked, leadStreakBreached, nearDuplicate, policyReview, rankCandidates, similarity, sourceStats, spotState } from "../lib/creativity.ts";
import { addLeads } from "../lib/leads.ts";
import { Ledger, type LedgerEntry } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

function world(leads: Record<string, unknown> = {}) {
  const dir = tmp();
  const cfg = resolveConfig({ workspace: dir, leads }, { cwd: dir });
  const ledger = new Ledger(path.join(dir, "l.jsonl"));
  const trial = (label: string, verdict: string, extra: Partial<LedgerEntry> = {}) => ledger.append({ kind: "variant", label, verdict, ...extra });
  return { cfg, ledger, trial, dir: cfg.stateDir };
}
const card = (id: string, hotspot: string, over: Record<string, unknown> = {}) => ({ id, title: `idea ${id}`, idea: "Read each weight once for all rows.", hotspot, credits: [{ url: `https://x/${id}` }], ...over });
const fams = [
  { name: "MoE experts", sharePct: 36, bwPct: 40, kernels: ["g_ink_moe_gu_nvfp4", "g_ink_moe_dn_nvfp4"] },
  { name: "head", sharePct: 24, bwPct: 90, kernels: ["g_head_mv"] },
  { name: "attention", sharePct: 3, kernels: ["g_ink_attn_q4"] },
];

test("the record: trials and kept wins by source; baselines, no-ops and infrastructure failures are not trials", () => {
  const w = world();
  w.trial("t1", "baseline (first measurement becomes the champion)");
  w.trial("t2", "better");
  w.trial("t3", "worse", { lead: "gufo-1" });
  w.trial("t4", "better", { lead: "gufo-2" });
  w.trial("t5", "rejected: no-op: the built package is byte-identical");
  w.trial("t6", "failed: build: x");
  recordNote(w.ledger, { kind: "idea", text: "fuse topk into gate/up", target: "g_ink_moe_gu" });
  const s = sourceStats(w.ledger, 6);
  assert.deepEqual([s.own, s.ownKept, s.lead, s.leadKept, s.ideas], [1, 1, 2, 1, 1]);
  assert.match(formatSources(s), /^ideas: 1 trials of your own \(1 kept, 100% kept\), 2 from leads \(1 kept, 50% kept\)/);
});

test("ranking by expected gain: hot-spot share x roofline gap x P(success); a failing lead decays; saturated and closed hot spots are masked", () => {
  const w = world({ ownIdeasFirst: 0 });
  w.trial("t1", "baseline (first)", { profileFamilies: fams });
  addLeads(w.dir, [card("moe", "g_ink_moe"), card("head", "g_head"), card("attn", "attn", { fit: "adapt" })]);
  const idea = recordNote(w.ledger, { kind: "idea", text: "split the MoE gate/up over two waves", target: "g_ink_moe_gu" });
  let cs = rankCandidates(w.dir, w.ledger, w.cfg, "t1");
  assert.deepEqual(cs.map((c) => c.id), [idea.id, "moe", "attn", "head"], "an untried own idea gets the exploration bonus; the head is masked last");
  assert.match(cs.at(-1)!.masked!, /at 90% of its bandwidth roofline/);
  assert.equal(cs[1].score.toFixed(3), (0.36 * 0.6 * 0.3).toFixed(3));

  w.trial("t2", "worse", { lead: "moe", kernels: ["g_ink_moe_gu_nvfp4"] });
  cs = rankCandidates(w.dir, w.ledger, w.cfg, "t1");
  assert.equal(cs.find((c) => c.id === "moe")!.score.toFixed(3), ((0.36 * 0.6 * 0.3) / 2).toFixed(3), "one failure halves it");
  for (const t of ["t3", "t4", "t5", "t6", "t7"]) w.trial(t, "noise", { kernels: ["g_ink_moe_dn_nvfp4"] });
  cs = rankCandidates(w.dir, w.ledger, w.cfg, "t1");
  assert.match(cs.find((c) => c.id === "moe")!.masked!, /closed after 6 non-improving trials/);
  w.trial("t8", "better", { kernels: ["g_ink_attn_q4"] });
  assert.equal(rankCandidates(w.dir, w.ledger, w.cfg, "t1").find((c) => c.id === "moe")!.masked, undefined, "a new champion reopens it");
});

test("own ideas first, until stuck: a hot spot's leads open after 3 misses on it with the same bottleneck", () => {
  const w = world();
  const lead = { hotspot: "g_ink_moe_gu" };
  assert.match(leadLocked(w.dir, w.ledger, w.cfg, lead)!, /first record 2 more ideas of your own for g_ink_moe_gu/);
  recordNote(w.ledger, { kind: "idea", text: "split K over two waves", target: "g_ink_moe_gu_nvfp4" });
  recordNote(w.ledger, { kind: "idea", text: "attention: wider tiles", target: "g_attn" });
  assert.match(leadLocked(w.dir, w.ledger, w.cfg, lead)!, /1 more idea of your own/, "an idea for another kernel does not count");
  assert.equal(ideasFor(w.ledger, "g_attn").length, 1);

  const s = world();
  for (const t of ["t2", "t3"]) s.trial(t, "noise", { kernels: ["g_ink_moe_gu_nvfp4"], limiters: { g_ink_moe_gu_nvfp4: "vgpr" } });
  assert.ok(leadLocked(s.dir, s.ledger, s.cfg, lead), "2 misses: not stuck yet");
  s.trial("t4", "worse", { kernels: ["g_ink_moe_gu_nvfp4"], limiters: { g_ink_moe_gu_nvfp4: "vgpr" } });
  assert.deepEqual(spotState(s.dir, s.ledger, "g_ink_moe_gu"), { misses: 3, sameBottleneck: true });
  assert.equal(leadLocked(s.dir, s.ledger, s.cfg, lead), undefined, "3 misses, same bottleneck: stuck, leads open");

  const moved = world();
  moved.trial("t2", "noise", { kernels: ["g_ink_moe_gu_nvfp4"], limiters: { g_ink_moe_gu_nvfp4: "vgpr" } });
  moved.trial("t3", "noise", { kernels: ["g_ink_moe_gu_nvfp4"], limiters: { g_ink_moe_gu_nvfp4: "lds" } });
  moved.trial("t4", "noise", { kernels: ["g_ink_moe_gu_nvfp4"], limiters: { g_ink_moe_gu_nvfp4: "max_waves" } });
  assert.ok(leadLocked(moved.dir, moved.ledger, moved.cfg, lead), "the bottleneck keeps moving: the agent is still learning");
});

test("at most two lead trials in a row", () => {
  const w = world();
  w.trial("t2", "worse", { lead: "a" });
  assert.equal(leadStreakBreached(w.ledger, w.cfg), undefined);
  w.trial("t3", "noise", { lead: "b" });
  assert.match(leadStreakBreached(w.ledger, w.cfg)!, /your last 2 trials were leads: try an idea of your own next/);
  w.trial("t4", "noise");
  assert.equal(leadStreakBreached(w.ledger, w.cfg), undefined);
});

test("novelty: a change nearly the same as a recent unkept one with the same env is caught; a sweep by env knob is not", () => {
  const w = world();
  const lines = Array.from({ length: 40 }, (_, i) => `acc[${i}] = fmaf(w[${i}], x[${i}], acc[${i}]);`);
  const sig = diffSignature(lines);
  w.trial("t2", "noise", { diffSig: sig, env: { TILE: "64" } });
  const tweak = diffSignature([...lines.slice(0, 39), "acc[39] = fmaf(w[39], x[39], acc[39]); // same"]);
  assert.ok(similarity(sig, tweak) >= 0.95);
  assert.equal(nearDuplicate(w.ledger, tweak, { TILE: "64" }, 0.95)?.label, "t2");
  assert.equal(nearDuplicate(w.ledger, tweak, { TILE: "128" }, 0.95), undefined, "a different knob is a sweep, not a duplicate");
  assert.equal(nearDuplicate(w.ledger, diffSignature(lines.slice(0, 20)), { TILE: "64" }, 0.95), undefined, "half the change is a different change");
  // Undecided ones are no twins: measuring the same change again pools their pairs (t88 was refused as t83's twin).
  const w2 = world();
  w2.trial("t83", "stack: dec64k_tps +2.95% [+1.74%, +4.18%] ...; parked on the stack", { diffSig: sig, env: {} });
  w2.trial("t84", "inconclusive", { diffSig: sig, env: {} });
  assert.equal(nearDuplicate(w2.ledger, sig, {}, 0.95), undefined);
});

test("the pre-registered review: after enough trials, leads winning as often as own ideas is reported once", () => {
  const w = world({ reviewAfter: 4 });
  w.trial("t2", "better", { lead: "a" });
  w.trial("t3", "worse");
  w.trial("t4", "noise");
  assert.equal(policyReview(w.ledger, 4), undefined, "too few trials");
  w.trial("t5", "worse", { lead: "b" });
  assert.match(policyReview(w.ledger, 4)!, /leads win 50% of their trials and your own ideas 0%: the own-ideas-first gate may be relaxed/);
});

test("the candidate list never shows a locked lead's id or title", () => {
  const w = world();
  w.trial("t1", "baseline (first)", { profileFamilies: fams });
  addLeads(w.dir, [card("secret-lead", "g_ink_moe", { title: "decode once for all rows" })]);
  const text = formatCandidates(rankCandidates(w.dir, w.ledger, w.cfg, "t1"));
  assert.doesNotMatch(text, /secret-lead|decode once/);
  assert.match(text, /lead \(locked\) \[g_ink_moe\] .*opens once you record 2 more ideas of your own for g_ink_moe/);
});

test("a stacked trial attributes every idea in it: each counts as tried, and the hot spot of each sees the trial", () => {
  const w = world({ ownIdeasFirst: 0 });
  w.trial("t1", "baseline (first)", { profileFamilies: fams });
  const a = recordNote(w.ledger, { kind: "idea", text: "pad the expert stride", target: "g_ink_moe_gu" });
  const b = recordNote(w.ledger, { kind: "idea", text: "hoist the scale load", target: "g_ink_attn" });
  const c = recordNote(w.ledger, { kind: "idea", text: "unroll by 2", target: "g_ink_moe_dn" });
  w.trial("t2", "noise", { ideas: [a.id, b.id] });
  assert.deepEqual(rankCandidates(w.dir, w.ledger, w.cfg, "t1").filter((x) => x.kind === "idea").map((x) => x.id), [c.id], "both stacked ideas count as tried");
  assert.equal(spotState(w.dir, w.ledger, "g_ink_attn").misses, 1);
  assert.equal(spotState(w.dir, w.ledger, "g_ink_moe_gu").misses, 1);
});

test("an algorithmic lever with an expected end-to-end gain outranks small kernel tuning, and skips the own-ideas gate", async () => {
  const { checkLead } = await import("../lib/leads.ts");
  const { staleHighValue, highValue } = await import("../lib/creativity.ts");
  const w = world();
  w.trial("t1", "baseline (first)", { profileFamilies: fams });
  const coupled = card("coupled", "", { hotspot: undefined, priority: 1, expectedGain: { metric: "dec_tps", pct: [15, 25] }, title: "coupled DSpark proposals" });
  addLeads(w.dir, [coupled, card("moe-tile", "g_ink_moe", { title: "MoE tile tweak" })]);
  for (let i = 0; i < 2; i++) recordNote(w.ledger, { kind: "idea", text: "moe idea", target: "g_ink_moe_gu" });
  const cs = rankCandidates(w.dir, w.ledger, w.cfg, "t1").filter((c) => c.kind === "lead");
  assert.deepEqual(cs.map((c) => c.id), ["coupled", "moe-tile"]);
  assert.match(cs[0].why, /expected 15% on dec_tps end to end/);
  assert.equal(highValue(w.cfg, coupled), true);
  assert.equal(leadLocked(w.dir, w.ledger, w.cfg, coupled), undefined, "priority 1: not held behind the gate");
  assert.equal(checkLead({ ...coupled, expectedGain: { metric: "dec_tps" } as any }), 'expectedGain must be {"metric": "dec_tps", "pct": 15} or a [low, high] range');

  for (const t of ["t2", "t3"]) w.trial(t, "noise", { ts: new Date(Date.now() + 60_000).toISOString() } as any);
  assert.deepEqual(staleHighValue(w.dir, w.ledger, w.cfg), []);
  w.trial("t4", "noise", { ts: new Date(Date.now() + 60_000).toISOString() } as any);
  assert.deepEqual(staleHighValue(w.dir, w.ledger, w.cfg).map((x) => [x.lead.id, x.waited]), [["coupled", 3]]);
});

test("an unmeasured trial (or one reclassified as unmeasured later) is neither a near-duplicate nor a repeat, and reads as unmeasured", async () => {
  const { findRepeat, UNMEASURED } = await import("../lib/trial.ts");
  const w = world();
  const lines = Array.from({ length: 40 }, (_, i) => `acc[${i}] = fmaf(w[${i}], x[${i}], acc[${i}]);`);
  const sig = diffSignature(lines);
  w.trial("t61", `${UNMEASURED}: perf: the champion's run failed`, { diffSig: sig, conditions: { hash: "h61" } });
  assert.equal(nearDuplicate(w.ledger, sig, {}, 0.95), undefined, "an unmeasured trial is no twin");
  // t64 passed perf and guards, then its remote gate crashed because the harness did not ship {src}/kit.
  w.trial("t64", "rejected: gate: RuntimeError: kit at /box/.loom-distro/trees/t64/kit lacks draft/gen_p01_readback_ir.py", { diffSig: sig, conditions: { hash: "h64" } });
  w.trial("t65", "worse", { diffSig: diffSignature(["other();"]) });
  assert.equal(nearDuplicate(w.ledger, sig, {}, 0.95)?.label, "t64");
  assert.match(findRepeat(w.ledger, "h64")!, /already tried as t64/);
  w.ledger.unmeasure("t64", "the box runner did not ship the trial tree for the remote gate (fixed in f976437)");
  assert.equal(nearDuplicate(w.ledger, sig, {}, 0.95), undefined);
  assert.equal(findRepeat(w.ledger, "h64"), undefined);
  assert.match(w.ledger.latest("t64")!.verdict!, /^could not measure: the box runner did not ship .* \(recorded as: rejected: gate: RuntimeError/);
  assert.equal(w.ledger.latest("t65")!.verdict, "worse", "other trials are untouched");
});

test("a trial rejected before any measurement (static/compile kernel check, integrity stop) is no near-duplicate; a reclassified trial's harness lever row reads inconclusive (AUDIT P5)", () => {
  const w = world();
  const lines = Array.from({ length: 40 }, (_, i) => `acc[${i}] = fmaf(w[${i}], x[${i}], acc[${i}]);`);
  const sig = diffSignature(lines);
  w.trial("t36", "rejected: kernels: g_ink_attn_split_span_q4: occupancy 43% < the champion's 50%", { diffSig: sig });
  w.trial("t70", "rejected: kernels: compile g_ink_moe_combine failed: error", { diffSig: sig });
  w.trial("t71", "rejected: integrity: protected files changed since they were approved (bench/golden.json)", { diffSig: sig });
  assert.equal(nearDuplicate(w.ledger, sig, {}, 0.95), undefined, "none of them measured the idea");
  w.trial("t73", "worse", { diffSig: sig });
  assert.equal(nearDuplicate(w.ledger, sig, {}, 0.95)?.label, "t73", "a measured rejection still is");
  w.ledger.append({ kind: "lever", source: "harness", lever: "x", outcome: "rejected", reason: "integrity: protected files changed", evidence: "t71 abc" });
  w.ledger.append({ kind: "lever", source: "harness", lever: "y", outcome: "rejected", reason: "worse", evidence: "t73 def" });
  w.ledger.unmeasure("t71", "the harness's own finish overwrote the goldens (fixed in c8759cc/417b2f4)");
  const levers = w.ledger.query({ kind: "lever" });
  assert.equal(levers.find((l) => l.lever === "x")!.outcome, "inconclusive");
  assert.match(levers.find((l) => l.lever === "x")!.reason!, /^could not measure: the harness's own finish/);
  assert.equal(levers.find((l) => l.lever === "y")!.outcome, "rejected", "other trials' rows are untouched");
});

test("Ledger.amend corrects a trial's recorded conditions and keeps its verdict (local trials recorded as sdk 0.3 ran on 0.2)", () => {
  const w = world();
  w.trial("t80", "inconclusive", { conditions: { hash: "h80", sdk: "0.3.0" } });
  w.trial("t82", "worse", { conditions: { hash: "h82", sdk: "0.3.0", box: "rig2" } });
  w.ledger.amend("t80", { sdk: "0.2.0" }, "local loom-compile/loom-serve were hrx-loom 0.2 (fixed in a085beb)");
  const t80 = w.ledger.latest("t80")!;
  assert.equal(t80.conditions?.sdk, "0.2.0");
  assert.equal(t80.conditions?.hash, "h80");
  assert.equal(t80.verdict, "inconclusive", "the verdict stands: both arms ran on the same SDK");
  assert.match(t80.amended!, /hrx-loom 0\.2/);
  assert.equal(w.ledger.latest("t82")!.conditions?.sdk, "0.3.0", "other trials untouched");
});
