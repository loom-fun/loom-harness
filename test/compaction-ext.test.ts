// The compaction extension driven by a fake pi: the model is replaced by test
// code that emits the same events pi does. No LLM, no GPU.
//
//   node --test test/compaction-ext.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import compaction from "../extensions/compaction.ts";
import { Ledger } from "../lib/ledger.ts";
import { enqueue } from "../lib/queue.ts";
import { tmp } from "./helpers.ts";

function harness() {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", compaction: { minTurnsBetween: 3, checkpointTimeoutTurns: 2 } }));
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const commands: Record<string, any> = {};
  const sent: any[] = [];
  const compactCalls: any[] = [];
  const pi: any = {
    on: (e: string, fn: Function) => (handlers[e] ??= []).push(fn),
    registerTool: (t: any) => (tools[t.name] = t),
    registerCommand: (n: string, c: any) => (commands[n] = c),
    sendMessage: (m: any, o: any) => sent.push({ m, o }),
  };
  compaction(pi);
  const ctx: any = { cwd: ws, ui: { notify() {} }, compact: (o: any) => compactCalls.push(o), pending: false, hasPendingMessages: () => ctx.pending };
  const fire = async (e: string, ev: any) => {
    let r: any;
    for (const fn of handlers[e] ?? []) r = (await fn(ev, ctx)) ?? r;
    return r;
  };
  const turn = (ctxTokens: number, tools: string[] = ["bash"]) =>
    fire("turn_end", { message: { usage: { input: 1000, cacheRead: ctxTokens - 1000, output: 100 }, content: tools.map((name) => ({ type: "toolCall", name })) } });
  return { ws, ctx, tools, commands, sent, compactCalls, fire, turn, ledger: () => new Ledger(path.join(ws, ".loom-distro", "experiments.jsonl")) };
}

test("the full cycle: checkpoint, notes, handoff, compaction with a structured summary", async () => {
  const h = harness();
  await h.fire("session_start", { reason: "startup" });
  await h.turn(100_000);
  assert.equal(h.sent.length, 0);

  await h.turn(260_000); // soft threshold at a boundary
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].m.customType, "loom-checkpoint");
  assert.equal(h.sent[0].o.triggerTurn, true);

  await h.turn(262_000); // waiting for the model to write notes
  assert.equal(h.compactCalls.length, 0);

  // the model writes a finding, a lever conclusion and a handoff
  await h.tools.loom_note.execute("1", { kind: "finding", text: "head_select is 64 serial passes on one CU", evidence: "gen_llm.py:4296" });
  await h.tools.loom_note.execute("2", { kind: "lever", lever: "far-k16", outcome: "rejected", text: "VGPR 243 > 216" });
  await h.tools.loom_note.execute("3", { kind: "handoff", text: "Goal: sampler. Next: 1) kernel 2) unit 3) try" });
  await h.turn(264_000);
  assert.equal(h.compactCalls.length, 1);

  // pi asks for a summary: we supply it, with the user's words and the notes
  const res = await h.fire("session_before_compact", {
    reason: "manual",
    preparation: { firstKeptEntryId: "k1", tokensBefore: 264_000, fileOps: { read: new Set(["kit/gen_llm.py"]), edited: new Set(["kit/gen_llm.py"]) } },
    branchEntries: [
      { type: "message", message: { role: "user", content: [{ type: "text", text: "lossless only, do not upload to HF" }] } },
      { type: "message", message: { role: "assistant", content: [] } },
    ],
  });
  assert.equal(res.compaction.firstKeptEntryId, "k1");
  const s: string = res.compaction.summary;
  for (const must of ["lossless only, do not upload to HF", "head_select is 64 serial passes", "far-k16: rejected", "Goal: sampler", "gen_llm.py", "Directives"]) assert.ok(s.includes(must), `missing ${must}`);

  // after compaction no orientation is added: our summary already carries it
  await h.fire("session_compact", { fromExtension: true });
  assert.equal(h.sent.filter((x) => x.m.customType === "loom-orientation").length, 0);
});

test("the transient ladder's request: the harness summary even without a fresh handoff, once", async () => {
  const { requestHarnessSummary } = await import("../lib/supervise.ts");
  const h = harness();
  await h.fire("session_start", {});
  requestHarnessSummary(path.join(h.ws, ".loom-distro"));
  const res = await h.fire("session_before_compact", { reason: "manual", preparation: {}, branchEntries: [] });
  assert.ok(res?.compaction?.summary, "the harness summary, not the model's");
  // The request is one-shot; every compaction gets the harness summary anyway now (one summary, ours).
  const again = await h.fire("session_before_compact", { reason: "threshold", preparation: {}, branchEntries: [] });
  assert.match(again.compaction.summary, /^# Session state/);
});

test("without a fresh handoff the harness summary is still the one returned; another extension's stored summary raises an incident and the state is added", async () => {
  const h = harness();
  await h.fire("session_start", {});
  const res = await h.fire("session_before_compact", { reason: "threshold", preparation: {}, branchEntries: [] });
  assert.match(res.compaction.summary, /^# Session state \(rebuilt by the harness/, "ours, never a model-written one instead");
  await h.tools.loom_note.execute("1", { kind: "gotcha", text: "audit ignores ad_hoc rows" });
  // pi-cached-compaction's handler ran after ours and won: its summary was stored.
  await h.fire("session_compact", { fromExtension: true, compactionEntry: { summary: "## Goal\nKeep optimizing.\n## Progress\n..." } });
  const ev = fs.readFileSync(path.join(h.ws, ".loom-distro", "events.jsonl"), "utf-8");
  assert.match(ev, /"type":"incident","text":"the compaction stored another summary \(\d+ chars, starting .{1,3}## Goal Keep optimizing/);
  const o = h.sent.find((x) => x.m.customType === "loom-orientation");
  assert.ok(o, "orientation sent");
  assert.match(o.m.content, /audit ignores ad_hoc rows/);
  assert.equal(o.o.deliverAs, "nextTurn");
});

test("no handoff, no compaction: the checkpoint is sent once more after 6 turns, never compacted on a timeout; only the emergency threshold compacts, with the ledger summary and an incident", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await h.turn(260_000);
  assert.equal(h.sent.filter((x) => x.m.customType === "loom-checkpoint").length, 1);
  for (let i = 0; i < 5; i++) await h.turn(262_000 + i);
  assert.equal(h.compactCalls.length, 0, "no compaction on a turn timeout");
  await h.turn(270_000); // 6 turns after the request
  const cps = h.sent.filter((x) => x.m.customType === "loom-checkpoint");
  assert.equal(cps.length, 2);
  assert.match(cps[1].m.content, /^Reminder: the context checkpoint is still open, and nothing is compacted until you finish it/);
  for (let i = 0; i < 10; i++) await h.turn(300_000 + i);
  assert.equal(h.sent.filter((x) => x.m.customType === "loom-checkpoint").length, 2, "asked twice, then left to finish");
  assert.equal(h.compactCalls.length, 0);
  await h.turn(645_000); // past emergencyTokens (640k, under pi's own auto-compaction)
  assert.equal(h.compactCalls.length, 1);
  assert.match(fs.readFileSync(path.join(h.ws, ".loom-distro", "events.jsonl"), "utf-8"), /"type":"incident","text":"emergency compaction: emergency: context 645k >= 640k without a finished handoff/);
  const res = await h.fire("session_before_compact", { reason: "manual", preparation: {}, branchEntries: [] });
  assert.match(res.compaction.summary, /^# Session state/);
});

test("compaction state survives a restart: a handoff older than the session's last compaction or the open checkpoint is not fresh", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await h.tools.loom_note.execute("1", { kind: "handoff", text: "13:03 handoff" });
  await new Promise((r) => setTimeout(r, 20));
  // Restart: the session's branch holds a compaction after that handoff (the 14:00 case, which read it as fresh).
  const compactedAt = new Date().toISOString();
  h.ctx.sessionManager = { getBranch: () => [{ type: "compaction", timestamp: compactedAt }] };
  await h.fire("session_start", { reason: "startup" });
  await new Promise((r) => setTimeout(r, 20)); // the checkpoint request comes later than that compaction
  await h.turn(260_000);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.sent.filter((x) => x.m.customType === "loom-checkpoint").length, 1, "a checkpoint, not a compaction with the stale handoff");
  // Restart again while the checkpoint is open: it is still open (persisted), and the old handoff still does not count.
  await h.fire("session_start", { reason: "startup" });
  assert.ok(fs.existsSync(path.join(h.ws, ".loom-distro", "checkpoint.json")));
  await h.turn(262_000, ["loom_note"]);
  assert.equal(h.compactCalls.length, 0);
  assert.equal(h.sent.filter((x) => x.m.customType === "loom-checkpoint").length, 1, "not asked again at once");
  await h.tools.loom_note.execute("2", { kind: "handoff", text: "fresh handoff after the checkpoint" });
  await h.turn(263_000, ["loom_note"]);
  assert.equal(h.compactCalls.length, 1);
  const res = await h.fire("session_before_compact", { reason: "manual", preparation: {}, branchEntries: [] });
  assert.match(res.compaction.summary, /fresh handoff after the checkpoint/);
  await h.fire("session_compact", { fromExtension: true, compactionEntry: { summary: res.compaction.summary } });
  assert.ok(!fs.existsSync(path.join(h.ws, ".loom-distro", "checkpoint.json")), "closed by the compaction");
});

test("an edit in progress holds off a soft compaction but not a hard one", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await h.turn(260_000, ["edit"]);
  await h.turn(261_000, ["edit"]);
  assert.equal(h.sent.length, 0);
  await h.turn(400_000, ["edit"]);
  assert.equal(h.sent.length, 1);
});

test("a handoff from before the last compaction is stale and ignored", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await h.tools.loom_note.execute("1", { kind: "handoff", text: "old handoff" });
  await new Promise((r) => setTimeout(r, 5));
  await h.fire("session_compact", { fromExtension: true });
  const res = await h.fire("session_before_compact", { reason: "threshold", preparation: {}, branchEntries: [] });
  assert.doesNotMatch(res.compaction.summary, /old handoff/, "the stale handoff is left out of the summary");
});

test("loom_note rejects a bad note with a message the model can act on", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await assert.rejects(h.tools.loom_note.execute("1", { kind: "lever", lever: "x", outcome: "rejected" }), /measured reason/);
});

test("/loom-compact asks for a checkpoint; `now` compacts immediately", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await h.commands["loom-compact"].handler("", { ui: { notify() {} }, compact: () => {} });
  assert.equal(h.sent[0].m.customType, "loom-checkpoint");
  let compacted = false;
  await h.commands["loom-compact"].handler("now", { ui: { notify() {} }, compact: () => (compacted = true) });
  assert.equal(compacted, true);
});

/** A trial in flight, submitted `agoMin` minutes ago, and a history of trials that took `trialMin` minutes each. */
function waitingOn(h: ReturnType<typeof harness>, trialMin: number, agoMin = 0) {
  const ledger = h.ledger();
  for (let i = 0; i < 3; i++) ledger.append({ kind: "variant", label: `t${i + 1}`, stages: [{ name: "perf", ok: true, seconds: trialMin * 60 }] });
  const submittedAt = new Date(Date.now() - agoMin * 60_000).toISOString();
  enqueue(path.join(h.ws, ".loom-distro"), { frozen: { trial: "t4", hash: "h", commit: "c", env: {}, submittedAt }, input: { lever: "x" } });
}

test("idle with a long trial in flight and a large context: checkpoint while the cache is warm, then compact", async () => {
  const h = harness();
  await h.fire("session_start", { reason: "startup" });
  waitingOn(h, 12);
  for (let i = 0; i < 3; i++) await h.turn(150_000, ["edit"]); // under the soft threshold: turn ends do nothing
  assert.equal(h.sent.length, 0);

  await h.fire("agent_end", { messages: [] });
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].m.customType, "loom-checkpoint");

  await h.tools.loom_note.execute("1", { kind: "handoff", text: "Goal: x. Waiting on t4. Next: 1) 2) 3)" });
  await h.turn(152_000, ["loom_note"]);
  await h.fire("agent_end", { messages: [] });
  assert.equal(h.compactCalls.length, 1);
});

test("no compaction before a wait when it would not pay: short trials, little context, nothing in flight, or a result already arriving", async () => {
  const short = harness();
  await short.fire("session_start", { reason: "startup" });
  waitingOn(short, 3);
  for (let i = 0; i < 3; i++) await short.turn(150_000, ["edit"]);
  await short.fire("agent_end", { messages: [] });
  assert.equal(short.sent.length, 0, "a 3 minute trial ends before the cache expires");

  const almostDone = harness();
  await almostDone.fire("session_start", { reason: "startup" });
  waitingOn(almostDone, 12, 10);
  for (let i = 0; i < 3; i++) await almostDone.turn(150_000, ["edit"]);
  await almostDone.fire("agent_end", { messages: [] });
  assert.equal(almostDone.sent.length, 0, "a trial 10 of its 12 minutes in is nearly done");

  const small = harness();
  await small.fire("session_start", { reason: "startup" });
  waitingOn(small, 12);
  for (let i = 0; i < 3; i++) await small.turn(60_000, ["edit"]);
  await small.fire("agent_end", { messages: [] });
  assert.equal(small.sent.length, 0, "a small context is cheap to re-send");

  const arriving = harness();
  await arriving.fire("session_start", { reason: "startup" });
  waitingOn(arriving, 12);
  for (let i = 0; i < 3; i++) await arriving.turn(150_000, ["edit"]);
  arriving.ctx.pending = true;
  await arriving.fire("agent_end", { messages: [] });
  assert.equal(arriving.sent.length, 0, "a result already queued will run on the warm cache");

  const idle = harness();
  await idle.fire("session_start", { reason: "startup" });
  for (let i = 0; i < 3; i++) await idle.turn(150_000, ["edit"]);
  await idle.fire("agent_end", { messages: [] });
  assert.equal(idle.sent.length, 0, "nothing in flight: the agent is done or waiting on the user, not on a result");
});

test("compacting in the middle of a run resumes the agent when done (the compaction aborts the run); so does an idle compaction (resumeIdle), unless the handoff says BLOCKED", async () => {
  const h = harness();
  await h.fire("session_start", { reason: "startup" });
  await h.tools.loom_note.execute("1", { kind: "handoff", text: "Goal: x. Next: 1) 2) 3)" });
  await h.turn(400_000, ["loom_note"]);
  assert.equal(h.compactCalls.length, 1);
  const marker = path.join(h.ws, ".loom-distro", "compacting.json");
  assert.ok(fs.existsSync(marker), "the supervisor can tell this abort is the harness's");
  h.compactCalls[0].onComplete({});
  assert.ok(!fs.existsSync(marker));
  const resume = h.sent.find((x) => x.m.customType === "loom-resume")!;
  assert.match(resume.m.content, /^Compaction is done\. Your run was interrupted by it, not by the user\. Continue where you left off.*keep the GPUs fed/);
  assert.deepEqual([resume.o.deliverAs, resume.o.triggerTurn], ["followUp", true]);

  // Idle, before a long wait: resumed too (Neon-Qwen sat idle after one with t5 measuring and work to prepare).
  await h.fire("session_compact", { fromExtension: true });
  waitingOn(h, 12);
  for (let i = 0; i < 3; i++) await h.turn(150_000, ["edit"]);
  await h.fire("agent_end", { messages: [] }); // asks for a checkpoint first
  await h.fire("agent_end", { messages: [] }); // no handoff yet: no compaction
  assert.equal(h.compactCalls.length, 1);
  await new Promise((r) => setTimeout(r, 20)); // the handoff is written well after the last compaction
  await h.tools.loom_note.execute("2", { kind: "handoff", text: "Goal: x. Waiting on t5. Next: 1) 2) 3)" });
  await h.fire("agent_end", { messages: [] }); // then compacts while idle
  assert.equal(h.compactCalls.length, 2);
  h.compactCalls[1].onComplete({});
  const resumes = h.sent.filter((x) => x.m.customType === "loom-resume");
  assert.equal(resumes.length, 2, "an idle compaction resumes too");
  assert.equal(resumes[1].m.content, "Compaction is done. Continue from your handoff: prepare and submit the next candidate, and keep the GPUs fed (a trial measuring does not stop you preparing the next one; loom_try queues it behind). If you are truly blocked, say why in one line.");
  assert.deepEqual([resumes[1].o.deliverAs, resumes[1].o.triggerTurn], ["followUp", true]);

  // A handoff that says BLOCKED: not resumed; an idle event says why.
  await h.fire("session_compact", { fromExtension: true });
  for (let i = 0; i < 3; i++) await h.turn(150_000, ["edit"]);
  await h.fire("agent_end", { messages: [] }); // checkpoint
  await new Promise((r) => setTimeout(r, 20));
  await h.tools.loom_note.execute("3", { kind: "handoff", text: "Goal: x.\nBLOCKED: the gate needs the build.sh fix from the setup agent\nNext: 1) 2) 3)" });
  await h.fire("agent_end", { messages: [] });
  assert.equal(h.compactCalls.length, 3);
  h.compactCalls[2].onComplete({});
  assert.equal(h.sent.filter((x) => x.m.customType === "loom-resume").length, 2, "BLOCKED: no resume");
  const ev = fs.readFileSync(path.join(h.ws, ".loom-distro", "events.jsonl"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)).filter((e) => e.type === "idle").pop();
  assert.match(ev.text, /compacted; not resumed, the handoff says BLOCKED: the gate needs the build\.sh fix from the setup agent/);
});

test("compaction.resumeIdle off: an idle compaction resumes nothing (as before); the checkpoint message tells the agent about BLOCKED", async () => {
  const { CHECKPOINT_MESSAGE, afterCompaction, handoffBlocked } = await import("../lib/compaction.ts");
  assert.match(CHECKPOINT_MESSAGE, /You are resumed right after the compaction\. Only if you are truly blocked .* start the handoff with a line "BLOCKED: <reason>"/);
  assert.deepEqual(afterCompaction({ midRun: false, resumeIdle: false, handoff: "Goal", what: "Compaction is done" }), {});
  assert.match(afterCompaction({ midRun: false, resumeIdle: true, handoff: "Goal", what: "Compaction failed (x)" }).message ?? "", /^Compaction failed \(x\)\. Continue from your handoff/);
  assert.deepEqual(afterCompaction({ midRun: true, resumeIdle: false, handoff: "**BLOCKED**: waiting for the user", what: "Compaction is done" }), { blocked: "waiting for the user" });
  assert.equal(handoffBlocked("not blocked any more; unBLOCKED: no"), undefined, "only a line that starts with BLOCKED:");
});

test("one compaction at a time, and its callbacks never throw after the session was replaced (pi died of an uncaught exception, 18:19)", async () => {
  const h = harness();
  await h.fire("session_start", {});
  await h.tools.loom_note.execute("1", { kind: "handoff", text: "Goal: x. Next: 1) 2) 3)" });
  await h.turn(460_000, ["loom_note"]); // hard: compacts
  assert.equal(h.compactCalls.length, 1);
  await h.turn(470_000, ["loom_note"]);
  await h.fire("agent_end", { messages: [] });
  assert.equal(h.compactCalls.length, 1, "no second compact decision while one is in flight");
  // The session is replaced (a reload) before the compaction reports back: the old ctx and pi now throw.
  h.ctx.ui = { notify() { throw new Error("stale ctx: session replaced"); } };
  const send = (h as any).sent;
  (h as any).sent = { push() { throw new Error("stale pi"); } };
  assert.doesNotThrow(() => h.compactCalls[0].onError(new Error("aborted by reload")));
  assert.doesNotThrow(() => h.compactCalls[0].onComplete({}));
  (h as any).sent = send;
  assert.ok(!fs.existsSync(path.join(h.ws, ".loom-distro", "compacting.json")), "the marker is cleared");
});
