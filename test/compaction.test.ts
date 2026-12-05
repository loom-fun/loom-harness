// Smart compaction: the policy that decides when, the notes that record what was
// learned, and the summary that keeps it. All deterministic; no model involved.
//
//   node --test test/compaction.test.ts

import assert from "node:assert/strict";
import * as path from "node:path";
import { test } from "node:test";
import { CHECKPOINT_MESSAGE, DEFAULT_POLICY, type PolicyState, buildSummary, decide, isBoundary, recordNote, shortenUserMessage } from "../lib/compaction.ts";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

const newLedger = () => new Ledger(path.join(tmp(), "ledger.jsonl"));
const state = (o: Partial<PolicyState> = {}): PolicyState => ({
  ctxTokens: 0,
  turn: 100,
  lastCompactionTurn: 0,
  recentTools: [["read"], ["bash"]],
  handoffFresh: false,
  busy: false,
  ...o,
});

test("below the soft threshold nothing happens", () => {
  assert.deepEqual(decide(DEFAULT_POLICY, state({ ctxTokens: 150_000 })), { action: "none" });
});

test("at the soft threshold, a boundary first asks for a checkpoint", () => {
  const d = decide(DEFAULT_POLICY, state({ ctxTokens: 210_000 }));
  assert.equal(d.action, "checkpoint");
});

test("mid-edit is not a boundary, so soft waits; hard does not", () => {
  const mid = state({ ctxTokens: 210_000, recentTools: [["edit"], ["bash"]] });
  assert.equal(isBoundary(mid), false);
  assert.deepEqual(decide(DEFAULT_POLICY, mid), { action: "none" });
  assert.equal(decide(DEFAULT_POLICY, { ...mid, ctxTokens: 360_000 }).action, "checkpoint");
});

test("a concluding tool in the last turn is a boundary even right after an edit", () => {
  assert.equal(isBoundary(state({ recentTools: [["edit"], ["loom_try"]] })), true);
  assert.equal(isBoundary(state({ recentTools: [["loom_note"]], busy: true })), false);
});

test("once the handoff is written, compaction goes ahead", () => {
  const d = decide(DEFAULT_POLICY, state({ ctxTokens: 220_000, checkpointRequestedAtTurn: 99, handoffFresh: true }));
  assert.equal(d.action, "compact");
});

test("after a checkpoint request: no compaction on a timeout; the checkpoint once more after checkpointResendTurns; the emergency threshold compacts", () => {
  const s = state({ ctxTokens: 220_000, checkpointRequestedAtTurn: 99 });
  assert.equal(decide(DEFAULT_POLICY, s).action, "none");
  assert.equal(decide(DEFAULT_POLICY, { ...s, turn: 102 }).action, "none", "no compaction on a timeout");
  const again = decide(DEFAULT_POLICY, { ...s, turn: 105 });
  assert.deepEqual([again.action, (again as any).resend], ["checkpoint", true]);
  assert.equal(decide(DEFAULT_POLICY, { ...s, turn: 120, checkpointResent: true }).action, "none", "asked twice, then left to finish");
  assert.equal(decide(DEFAULT_POLICY, { ...s, turn: 120, handoffFresh: true }).action, "compact");
  const e = decide({ ...DEFAULT_POLICY, emergencyTokens: 640_000 }, { ...s, ctxTokens: 650_000, turn: 100 });
  assert.deepEqual([e.action, (e as any).emergency], ["compact", true]);
  assert.equal(decide(DEFAULT_POLICY, { ...s, checkpointRequestedAtTurn: undefined, pending: true }).action, "none", "a trial result about to land comes first");
});

test("compaction never thrashes: nothing within minTurnsBetween of the last one", () => {
  assert.equal(decide(DEFAULT_POLICY, state({ ctxTokens: 900_000, turn: 10, lastCompactionTurn: 0 })).action, "none");
});

test("disabled means disabled", () => {
  assert.equal(decide({ ...DEFAULT_POLICY, enabled: false }, state({ ctxTokens: 900_000 })).action, "none");
});

test("the checkpoint message asks for findings, lever conclusions and exactly one handoff", () => {
  assert.match(CHECKPOINT_MESSAGE, /loom_note/);
  assert.match(CHECKPOINT_MESSAGE, /handoff/);
  assert.match(CHECKPOINT_MESSAGE, /next three steps/);
});

test("notes: findings are stored, a rejected lever must carry a measured reason, size is limited", () => {
  const l = newLedger();
  recordNote(l, { kind: "finding", text: "sconv_commit is rewritten to sconv_commit_cap inside @llm_verify", evidence: "gen_inkling2.py:1007" });
  assert.throws(() => recordNote(l, { kind: "lever", lever: "slc", outcome: "rejected" }), /measured reason/);
  assert.throws(() => recordNote(l, { kind: "lever", outcome: "open" }), /needs `lever`/);
  assert.throws(() => recordNote(l, { kind: "gotcha", text: "x".repeat(1300) }), /limited to 1200/);
  assert.throws(() => recordNote(l, { kind: "finding" }), /text/);
  recordNote(l, { kind: "lever", lever: "slc", outcome: "rejected", text: "SLC bit is page-table controlled on this APU" });
  assert.equal(l.levers()[0].outcome, "rejected");
  assert.equal(l.notes(["finding"]).length, 1);
});

test("a superseding note hides the one it replaces", () => {
  const l = newLedger();
  const a = recordNote(l, { kind: "decision", text: "use tile 128" });
  recordNote(l, { kind: "decision", text: "use tile 64 instead", supersedes: a.id });
  assert.deepEqual(l.notes(["decision"]).map((e) => e.text), ["use tile 64 instead"]);
});

test("skill expansions are shortened, ordinary messages are not", () => {
  assert.equal(shortenUserMessage('<skill name="loom-optimize" location="/x">\nlong text'), "[skill loom-optimize invoked]");
  assert.equal(shortenUserMessage("lossless only"), "lossless only");
});

function populated() {
  const l = newLedger();
  recordNote(l, { kind: "finding", text: "T=1.0 head_select runs 64 serial passes on 1 CU: +5.25 ms/tok", evidence: "gen_llm.py:4296" });
  recordNote(l, { kind: "gotcha", text: "perf.py --no-campaign rows are ad_hoc and ignored by audit" });
  recordNote(l, { kind: "lever", lever: "far-k16", outcome: "rejected", text: "VGPR 243 > 216 budget" });
  l.append({ kind: "variant", label: "f2nomask", env: { MOE_TILE: "128" }, metrics: { dec_tps: 48.6, pf8k_tps: 1642.9 }, verdict: "better" });
  recordNote(l, { kind: "handoff", text: "Goal: sampler cost. Doing: compact head select. Next: 1) kernel 2) unit 3) loom_try." });
  return l;
}

test("the summary keeps the user's words, rules, state, levers, findings, experiments and the handoff", () => {
  const s = buildSummary({
    userMessages: ["lossless only. do not upload to HF", '<skill name="loom-optimize" location="/x">huge', "no use xhigh give it more time"],
    rules: "never kill by process name",
    ledger: populated(),
    champion: { label: "r7", metrics: { dec_tps: 48.6 } },
    targets: { dec_tps: 56 },
    budget: { leftMin: 95, totalMin: 180 },
    dirtyFiles: ["kit/gen_llm.py"],
    jobs: ["bench-r8: running 4m"],
  });
  for (const must of ["lossless only. do not upload to HF", "[skill loom-optimize invoked]", "no use xhigh", "never kill by process name", "champion: r7", "87% of 56", "budget left: 95 min", "kit/gen_llm.py", "bench-r8", "far-k16: rejected - VGPR 243 > 216", "head_select runs 64 serial passes", "perf.py --no-campaign", "f2nomask {MOE_TILE=128}", "Goal: sampler cost"]) {
    assert.ok(s.includes(must), `missing: ${must}`);
  }
  assert.ok(s.indexOf("Directives") < s.indexOf("## State") && s.indexOf("## State") < s.indexOf("Handoff"));
});

test("with no champion the summary says the next trial is the baseline", () => {
  const s = buildSummary({ userMessages: [], ledger: newLedger() });
  assert.match(s, /champion: none yet/);
});

test("an oversize summary is trimmed from the least important sections, never the directives or handoff", () => {
  const l = newLedger();
  for (let i = 0; i < 80; i++) recordNote(l, { kind: "finding", text: `finding ${i} ${"detail ".repeat(40)}` });
  for (let i = 0; i < 60; i++) l.append({ kind: "variant", label: `v${i}`, metrics: { dec_tps: i }, verdict: "noise" });
  recordNote(l, { kind: "handoff", text: "HANDOFF-KEEP next: do the thing" });
  const s = buildSummary({ userMessages: ["DIRECTIVE-KEEP never upload"], ledger: l, maxChars: 6000, modifiedFiles: Array.from({ length: 40 }, (_, i) => `f${i}.py`) });
  assert.ok(s.length <= 6500, `length ${s.length}`);
  assert.ok(s.includes("DIRECTIVE-KEEP") && s.includes("HANDOFF-KEEP"));
  assert.ok(s.includes("finding 79"), "newest findings survive");
  assert.ok(!s.includes("finding 0 "), "oldest findings go first");
});

test("includeHandoff false omits the handoff section", () => {
  assert.ok(!buildSummary({ userMessages: [], ledger: populated(), includeHandoff: false }).includes("Goal: sampler cost"));
});

test("the summary carries the user's standing rules and the work queue, never trimmed away", async () => {
  const { tmp } = await import("./helpers.ts");
  const ledger = new Ledger(path.join(tmp(), "l.jsonl"));
  for (let i = 0; i < 200; i++) ledger.append({ kind: "note", noteKind: "finding", text: `finding ${i} `.repeat(30) });
  const s = buildSummary({ userMessages: [], ledger, standingRules: ["perf sweeps at seeded T=1.0 only"], queue: ["[x] q1 long-context round (commit 470597e)", "[>] q2 gufo part A"], maxChars: 3000 });
  assert.match(s, /## Standing rules the user added during the run \(follow them\)\n- perf sweeps at seeded T=1\.0 only/);
  assert.match(s, /## Work queue \(the user's order; loom_queue to start, finish or stop items\)\n\[x\] q1 long-context round \(commit 470597e\)\n\[>\] q2 gufo part A/);
});

test("a bare harness command sent as text is not kept as a user directive", () => {
  const s = buildSummary({ userMessages: ["/loom-reload", "Push prefill to the ceiling.", " /loom-reload "], ledger: newLedger() });
  assert.match(s, /Push prefill to the ceiling\./);
  assert.doesNotMatch(s, /loom-reload/);
});
