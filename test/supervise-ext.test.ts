// The supervise extension driven by a fake pi: inbox delivery, the queue tools, what happens when a run ends, the
// watchdog, and reactions to events (scouts, overseer). No LLM, no GPU; the 3-second tick is driven by mock timers.
//
//   node --test test/supervise-ext.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock, test } from "node:test";
import supervise from "../extensions/supervise.ts";
import { emitEvent, readEvents } from "../lib/events.ts";
import { addRule, post, wakeDue } from "../lib/inbox.ts";
import { resolveConfig } from "../lib/config.ts";
import { addItem, items } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

function harness(config: Record<string, unknown> = {}) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...config }));
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const sent: Array<{ type: string; content: string; as: string }> = [];
  const userMessages: string[] = [];
  const commands: Record<string, any> = {};
  const pi: any = {
    on: (e: string, fn: Function) => (handlers[e] ??= []).push(fn),
    registerTool: (t: any) => (tools[t.name] = t),
    registerCommand: (n: string, c: any) => (commands[n] = c),
    sendMessage: (m: any, o: any) => sent.push({ type: m.customType, content: m.content, as: o.deliverAs }),
    // A slash command only runs when dispatched (expandPromptTemplates); otherwise the model gets it as text.
    sendUserMessage: (t: string, o?: { expandPromptTemplates?: boolean }) => userMessages.push(t.startsWith("/") && !o?.expandPromptTemplates ? `UNDISPATCHED ${t}` : t),
  };
  supervise(pi);
  const ctx: any = { cwd: ws, idle: true, pending: false, isIdle: () => ctx.idle, hasPendingMessages: () => ctx.pending };
  const fire = async (e: string, ev: any = {}) => {
    let r: any;
    for (const fn of handlers[e] ?? []) r = (await fn(ev, ctx)) ?? r;
    return r;
  };
  const cfg = resolveConfig({ workspace: ".", ...config }, { cwd: ws });
  const end = async (textOut = "Done with that step.", stopReason = "stop") => {
    await fire("agent_end", { messages: [{ role: "assistant", stopReason, content: [{ type: "text", text: textOut }] }] });
    await fire("agent_settled", { aborted: stopReason === "aborted" });
  };
  const events = () => readEvents(cfg.stateDir).map((e) => e.type);
  return { ws, cfg, ctx, tools, sent, fire, end, events, userMessages, commands };
}

/** A harness without the keep-fed nudge, for tests about the queue and idle flow. */
const quietHarness = () => harness({ supervise: { keepFed: false } });

/** Run the interval once and let its async work settle. */
async function tick() {
  mock.timers.tick(3000);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

test("inbox: now is steered in, next is a follow-up, after waits for the item in progress", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const h = harness();
    await h.fire("session_start");
    addItem(h.cfg.stateDir, "long-context round");
    await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
    post(h.cfg.stateDir, "stop the 30-minute bench: the HAL numbers already decide lever 1a", { when: "now" });
    post(h.cfg.stateDir, "new weights are downloaded");
    post(h.cfg.stateDir, "after this item, commit before the gufo round", { when: "after" });
    h.ctx.idle = false;
    await tick();
    assert.deepEqual(h.sent.map((s) => [s.as, s.content.replace(/\(\d\d:\d\d UTC\)/, "(t)")]), [
      ["steer", "Message from the user (t): stop the 30-minute bench: the HAL numbers already decide lever 1a"],
      ["followUp", "Message from the user (t): new weights are downloaded"],
    ]);
    h.ctx.idle = true;
    await tick();
    assert.equal(h.sent.length, 2, "an after message waits while an item is in progress, even when idle");
    const r = await h.tools.loom_queue.execute("2", { action: "done", note: "commit 470597e" }, undefined, undefined, h.ctx);
    assert.match(r.content[0].text, /q1 done[\s\S]*\[x\] q1 long-context round \(commit 470597e\)[\s\S]*Message from the user .*commit before the gufo round/);
  } finally {
    mock.timers.reset();
  }
});

test("inbox: a wake message waits while the idle agent waits on a job, and rides on its next wake-up", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const h = harness({ supervise: { wakeMaxHoldMin: 120 } });
    await h.fire("session_start");
    // A job of the agent's own still running (its pid is alive, no exit file yet).
    const jobs = path.join(h.cfg.stateDir, "jobs");
    fs.mkdirSync(jobs, { recursive: true });
    fs.writeFileSync(path.join(jobs, "bench.meta"), JSON.stringify({ name: "bench", cmd: "x", cwd: h.ws, pid: process.pid, startedAt: new Date().toISOString() }));
    post(h.cfg.stateDir, "credit rule: name the lead in every commit", { when: "wake", from: "overseer" });
    h.ctx.idle = true;
    await tick();
    assert.equal(h.sent.length, 0, "held: the job's end will wake the agent");
    h.ctx.pending = true; // the job's end (or a trial result) is about to start a run
    await tick();
    assert.deepEqual(h.sent.map((s) => [s.as, s.content.replace(/\(\d\d:\d\d UTC\)/, "(t)")]), [["followUp", "Message from overseer (t): credit rule: name the lead in every commit"]]);

    // Waiting on nothing: nothing else will wake it, so the message goes at once.
    fs.writeFileSync(path.join(jobs, "bench.exit"), "0\n");
    h.ctx.pending = false;
    post(h.cfg.stateDir, "dev push 12 is live", { when: "wake", from: "overseer" });
    await tick();
    assert.equal(h.sent.length, 2);
  } finally {
    mock.timers.reset();
  }
});

test("inbox: a wake message is not held past wakeMaxHoldMin", () => {
  const ts = new Date(0).toISOString();
  assert.equal(wakeDue({ ts }, { idle: true, waiting: true, maxHoldMin: 120 }, 119 * 60_000), false);
  assert.equal(wakeDue({ ts }, { idle: true, waiting: true, maxHoldMin: 120 }, 120 * 60_000), true);
  assert.equal(wakeDue({ ts }, { idle: false, waiting: true, maxHoldMin: 120 }, 0), true, "a running agent takes it as a follow-up");
});

test("loom_block on approval: raised like a question, no nudges while blocked, and the next wake-up ends it", async () => {
  const h = harness({ commands: { perf: "perf.sh {pkg}" } });
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "gate #63");
  const r = await h.tools.loom_block.execute("1", { on: "approval", text: "Merge #63 B1-Fused? Recommend yes: +2.1% decode, 48/48 0-ULP." }, undefined, undefined, h.ctx);
  assert.match(r.content[0].text, /woken when the answer arrives/);
  assert.deepEqual(h.events(), ["question"]);
  const before = h.sent.length;
  await h.end("Waiting for the merge decision.");
  assert.equal(h.sent.length, before, "no continue or keep-fed nudge while blocked");
  assert.ok(fs.existsSync(path.join(h.cfg.stateDir, "blocked.json")));
  await h.fire("agent_start");
  assert.ok(!fs.existsSync(path.join(h.cfg.stateDir, "blocked.json")), "the wake-up ends the block");
});

test("loom_block on lane: one quiet blocked event per block, not a stalled alarm per call; a re-block with no progress is the same block", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: Date.parse("2026-12-10T10:00:00Z") });
  try {
    const h = harness({ supervise: { blockStaleMin: 30 } });
    await h.fire("session_start");
    const block = (text: string) => h.tools.loom_block.execute("b", { on: "lane", from: "native", text }, undefined, undefined, h.ctx);
    await block("waits on native's gate for B1");
    await block("still waiting on native's gate");
    assert.deepEqual(h.events(), ["blocked"], "one event for the block, none per call, never stalled");
    // A wake-up (mail from another lane) ends the block; re-blocking with nothing done in between continues it.
    await h.fire("agent_start");
    assert.ok(!fs.existsSync(path.join(h.cfg.stateDir, "blocked.json")));
    mock.timers.setTime(Date.parse("2026-12-10T10:10:00Z"));
    await block("native has not posted yet");
    assert.deepEqual(h.events(), ["blocked"]);
    const b = JSON.parse(fs.readFileSync(path.join(h.cfg.stateDir, "blocked.json"), "utf-8"));
    assert.equal(b.since, "2026-12-10T10:00:00.000Z", "the block keeps its first time");
    assert.equal(b.text, "waits on native's gate for B1");
    assert.equal(b.calls, 3);
    // Past blockStaleMin it is a real stall: raised once.
    mock.timers.setTime(Date.parse("2026-12-10T10:31:00Z"));
    await tick();
    await tick();
    assert.deepEqual(h.events(), ["blocked", "stalled"]);
    assert.match(readEvents(h.cfg.stateDir).at(-1)!.text, /blocked on lane \(native\) since 12-10 10:00: waits on native's gate for B1 \(over 30 min\)/);
    // Progress after a wake-up makes the next block a new one.
    await h.fire("agent_start");
    await h.fire("tool_execution_start", { toolCallId: "e1", toolName: "edit", args: { path: "a.py" } });
    await h.fire("tool_execution_end", { toolCallId: "e1", toolName: "edit" });
    await block("waits on native's next gate");
    assert.deepEqual(h.events(), ["blocked", "stalled", "blocked"]);
    // Another lane is another block.
    await block("waits on kernels too");
    await h.tools.loom_block.execute("c", { on: "lane", from: "kernels", text: "waits on kernels" }, undefined, undefined, h.ctx);
    assert.deepEqual(h.events(), ["blocked", "stalled", "blocked", "blocked"]);
  } finally {
    mock.timers.reset();
  }
});

test("loom_block on approval: the same question again raises nothing new; a different one is asked", async () => {
  const h = harness();
  await h.fire("session_start");
  const ask = (text: string) => h.tools.loom_block.execute("a", { on: "approval", text }, undefined, undefined, h.ctx);
  await ask("Merge #63? Recommend yes.");
  await h.fire("agent_start");
  await ask("Merge #63? Recommend yes.");
  assert.deepEqual(h.events(), ["question"]);
  await ask("Push dev 12? Recommend yes.");
  assert.deepEqual(h.events(), ["question", "question"]);
});

test("loom_block on halt: the box's HALT is watched, and its clearing wakes the agent", async () => {
  const remote = tmp("halt-");
  fs.writeFileSync(path.join(remote, "ssh"), `for last; do :; done\nexec bash -c "$last"\n`);
  const boxes = [{ name: "dualrig", host: "x", sshBin: "bash", sshArgs: [path.join(remote, "ssh")], safeRun: { bg: "bg", wait: "wait", locks: remote } }];
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    fs.writeFileSync(path.join(remote, "HALT"), "amdgpu page fault\n");
    const held = harness({ boxes });
    await held.fire("session_start");
    await held.tools.loom_block.execute("1", { on: "halt", box: "dualrig", text: "re-run gate #55 once the box is back" }, undefined, undefined, held.ctx);
    await tick();
    await new Promise((r) => setTimeout(r, 500));
    assert.ok(!held.sent.some((m) => /HALT on dualrig is cleared/.test(m.content)), "still halted: nothing");
    fs.rmSync(path.join(remote, "HALT"));
    const h = harness({ boxes });
    await h.fire("session_start");
    const bad = await h.tools.loom_block.execute("1", { on: "halt", box: "nope", text: "x" }, undefined, undefined, h.ctx);
    assert.match(bad.content[0].text, /on halt needs box: one of dualrig/);
    await h.tools.loom_block.execute("2", { on: "halt", box: "dualrig", text: "re-run gate #55 once the box is back" }, undefined, undefined, h.ctx);
    await tick();
    for (let i = 0; i < 50 && !h.sent.some((m) => /cleared/.test(m.content)); i++) await new Promise((r) => setTimeout(r, 50));
    const m = h.sent.find((x) => /HALT on dualrig is cleared/.test(x.content))!;
    assert.equal(m.as, "followUp");
    assert.match(m.content, /re-run gate #55/);
    assert.ok(!fs.existsSync(path.join(h.cfg.stateDir, "blocked.json")));
  } finally {
    mock.timers.reset();
  }
});

test("end of a run: the queue is continued, and a question stops that and wakes the user", async () => {
  const h = harness();
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "gufo part A", { detail: "adapt to the new layout" });
  addItem(h.cfg.stateDir, "gufo part B");
  await h.end("Looked around.");
  assert.equal(h.sent.at(-1)!.type, "loom-continue");
  assert.match(h.sent.at(-1)!.content, /Start the next queue item: q1 gufo part A\nadapt to the new layout/);

  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  await h.fire("agent_start");
  await h.tools.loom_ask_user.execute("2", { question: "Old layout or new for the package? I recommend new." }, undefined, undefined, h.ctx);
  const before = h.sent.length;
  await h.end("Asked the user which layout to use.");
  assert.equal(h.sent.length, before, "no auto-continue after a question");
  assert.deepEqual(h.events(), ["question"]);

  await h.fire("agent_start");
  await h.end("Both layouts build.\nShould I drop the old one?");
  assert.equal(h.sent.length, before, "a run that ends asking is a question too");
  assert.deepEqual(h.events(), ["question", "question"]);
});

test("end of a run: an unanswered question holds auto-continue across later runs until the user replies", async () => {
  const h = harness();
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "quality fixes");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  await h.fire("agent_start");
  await h.tools.loom_ask_user.execute("2", { question: "Promote the fix as champion (A) or re-baseline (B)? I recommend A." }, undefined, undefined, h.ctx);
  await h.end("Asked the user.");
  const before = h.sent.length;

  // A later run (a job's end, a steer) that ends without asking again must not be continued: the question is still open.
  await h.fire("agent_start");
  await h.end("Standing by for the user's decision.");
  assert.equal(h.sent.length, before, "no auto-continue while the question is unanswered");

  // The user answers in the session: the queue is continued again.
  await h.fire("input", { type: "input", text: "A", source: "interactive" });
  await h.fire("agent_start");
  await h.end("Done with the next step.");
  assert.equal(h.sent.at(-1)!.type, "loom-continue", "continued after the answer");
});

test("end of a run: repeated stops without progress raise stalled instead of nudging forever; progress resets it", async () => {
  const h = harness({ supervise: { maxIdleContinues: 1 } });
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "sweep");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  await h.end();
  await h.end();
  assert.equal(h.sent.filter((s) => s.type === "loom-continue").length, 2);
  await h.end();
  assert.equal(h.sent.filter((s) => s.type === "loom-continue").length, 2);
  assert.deepEqual(h.events(), ["stalled"]);

  await h.fire("tool_execution_start", { toolCallId: "e1", toolName: "edit", args: { path: "kit/x.py" } });
  await h.fire("tool_execution_end", { toolCallId: "e1", toolName: "edit" });
  await h.end();
  assert.equal(h.sent.filter((s) => s.type === "loom-continue").length, 3, "an edit is progress: continued again");
});

test("end of a run: nothing in the queue is idle, a finished queue is announced once, an interruption is left alone", async () => {
  const h = harness({ supervise: { keepFed: false } });
  await h.fire("session_start");
  await h.end("Round finished: +8% at 150k.");
  assert.deepEqual(h.events(), ["idle"]);
  addItem(h.cfg.stateDir, "only item");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  await h.tools.loom_queue.execute("2", { action: "stop", note: "needs a write token" }, undefined, undefined, h.ctx);
  await h.end();
  await h.end();
  assert.deepEqual(h.events(), ["idle", "queue-empty"]);
  await h.end("", "aborted");
  assert.equal(h.events().length, 2);
  assert.equal(h.sent.length, 0);
});

test("keep fed (on by default): an end with no trial measuring or queued gets one nudge to submit the next candidate, then idle as before", async () => {
  const h = harness({ commands: { perf: "perf.sh {pkg}" } });
  await h.fire("session_start");
  await h.end("Analysed the profile; nothing submitted.");
  assert.equal(h.sent.length, 1);
  assert.equal(h.sent[0].type, "loom-continue");
  assert.match(h.sent[0].content, /^Keep the GPU fed: no trial is measuring or queued; prepare the next candidate and submit it with loom_try now/);
  assert.deepEqual(h.events(), []);
  await h.end("Still nothing worth measuring: the bound is under 1%.");
  assert.equal(h.sent.length, 1, "no second nudge without progress");
  assert.deepEqual(h.events(), ["idle"]);
});

test("the transient ladder in the session: retry, retry small, compact (harness summary) and resume, new session and stalled, then quiet; a normal end resets", async () => {
  const h = harness({ supervise: { keepFed: false } });
  let compacts = 0;
  h.ctx.compact = (o: any) => {
    compacts++;
    o.onComplete();
  };
  await h.fire("session_start");
  const fail = async () => {
    await h.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "Provider finish_reason: content_filter", content: [] }] });
    await h.fire("agent_settled", {});
  };
  const said = () => h.sent.map((x) => x.content);
  await fail();
  assert.match(said().at(-1)!, /^A transient provider error stopped your last turn; continue from your last completed step and do not restart in-flight trials\.$/);
  await fail();
  assert.match(said().at(-1)!, /do not re-print large outputs/);
  await fail();
  assert.equal(compacts, 1);
  assert.ok(fs.existsSync(path.join(h.cfg.stateDir, "force-harness-summary")), "the compaction uses the harness summary");
  assert.match(said().at(-1)!, /^Repeated provider errors[\s\S]*fresh context from the ledger summary and your handoff note/);
  await fail();
  assert.deepEqual(h.userMessages, ["/loom-fresh-session"]);
  assert.deepEqual(h.events().filter((t) => t === "stalled" || t === "stopped"), ["stalled"]);
  const n = h.sent.length;
  await fail();
  assert.equal(h.sent.length, n, "quiet after the last rung");
  assert.deepEqual(h.events().filter((t) => t === "stalled"), ["stalled"]);
  // The command opens a new session oriented from the harness state.
  const oriented: string[] = [];
  let parent: string | undefined;
  await h.commands["loom-fresh-session"].handler("", { sessionManager: { getSessionFile: () => "/s/old.jsonl" }, newSession: async (o: any) => ((parent = o.parentSession), await o.withSession({ sendMessage: async (m: any) => oriented.push(m.content) }), { cancelled: false }) });
  assert.equal(parent, "/s/old.jsonl");
  assert.match(oriented[0], /^A new session after repeated provider errors[\s\S]*loom_status and loom_queue list, re-read AGENTS\.md and your last handoff note/);
  // A normal end clears the episode: the next error starts at the first rung again.
  await h.end("Back to work: step 4 done.");
  await fail();
  assert.match(said().at(-1)!, /continue from your last completed step and do not restart in-flight trials\.$/);
});

test("transientBackoff: each rung waits a jittered 5-10 min instead of re-prompting at once; a settled run cancels the wait; a busy agent is not prompted", async () => {
  mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: Date.parse("2026-11-26T18:21:30Z") });
  try {
    const h = harness({ supervise: { keepFed: false, transientBackoff: { enabled: true } } });
    let compacts = 0;
    h.ctx.compact = (o: any) => {
      compacts++;
      o.onComplete();
    };
    await h.fire("session_start");
    const fail = async () => {
      await h.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "Request timed out.", content: [] }] });
      await h.fire("agent_settled", {});
    };
    const wait = async (min: number) => {
      mock.timers.tick(min * 60_000);
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
    };
    const said = () => h.sent.map((x) => x.content);
    // Rung 1: about 7 min (5.95-8.05), not at once.
    await fail();
    assert.equal(h.sent.length, 0, "no re-prompt at once");
    const t = JSON.parse(fs.readFileSync(path.join(h.cfg.stateDir, "transient.json"), "utf-8"));
    const waitMin = (t.retryAtMs - Date.now()) / 60_000;
    assert.ok(waitMin >= 5.9 && waitMin <= 8.1, `first wait ${waitMin} min`);
    await wait(5.9);
    assert.equal(h.sent.length, 0, "still waiting");
    await wait(2.3);
    assert.equal(h.sent.length, 1);
    assert.match(said().at(-1)!, /^A transient provider error stopped your last turn/);
    // Rung 2 (the retry failed too): longer, within 10 min.
    await fail();
    await wait(4.9);
    assert.equal(h.sent.length, 1, "no rapid chain");
    await wait(5.2);
    assert.match(said().at(-1)!, /do not re-print large outputs/);
    // Rung 3: the compaction waits as well.
    await fail();
    assert.equal(compacts, 0);
    await wait(10.1);
    assert.equal(compacts, 1);
    assert.match(said().at(-1)!, /^Repeated provider errors/);
    // A run that ends normally (the user typed meanwhile) cancels the waiting retry and ends the episode.
    await h.end("Back to work: step 4 done.");
    await fail();
    const n = h.sent.length;
    await h.end("The user's question answered.");
    await wait(10.1);
    assert.equal(h.sent.length, n, "the cancelled retry never goes");
    assert.ok(!fs.existsSync(path.join(h.cfg.stateDir, "transient.json")));
    // An agent busy when the wait ends is not prompted: its run's end decides.
    await fail();
    h.ctx.idle = false;
    await wait(10.1);
    assert.equal(h.sent.length, n);
  } finally {
    mock.timers.reset();
  }
});

test("no keep-fed nudge where trials do not run (no perf command): the lane has no loom_try to feed", async () => {
  const h = harness();
  await h.fire("session_start");
  await h.end("Wrote the brief for the next kernel.");
  assert.ok(!h.sent.some((m) => /loom_try|Keep the GPU fed/.test(m.content)), JSON.stringify(h.sent));
});

test("keep fed after a compaction before a wait: the settle skipped while the harness compacted is decided once it is done", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { markCompacting, clearCompacting } = await import("../lib/compaction.ts");
    const { enqueue, takeNext } = await import("../lib/queue.ts");
    const h = harness({ commands: { perf: "perf.sh {pkg}" } });
    await h.fire("session_start");
    enqueue(h.cfg.stateDir, { frozen: { trial: "t44", commit: "c", tree: "x", submittedAt: new Date().toISOString() }, input: { lever: "guards" } } as any);
    takeNext(h.cfg.stateDir);
    markCompacting(h.cfg.stateDir, false);
    await h.end("Submitted t44; waiting.");
    await tick();
    assert.equal(h.sent.length, 0, "nothing while the harness compacts");
    clearCompacting(h.cfg.stateDir);
    await tick();
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].content, /Keep the GPU fed: prepare and submit the next candidate GPU-free while t44 measures/);
    await tick();
    assert.equal(h.sent.length, 1, "once");
  } finally {
    mock.timers.reset();
  }
});

test("a standing rule reaches the queue tools' list and survives as state", async () => {
  const h = harness();
  await h.fire("session_start");
  addRule(h.cfg.stateDir, "perf sweeps at seeded T=1.0 only");
  addItem(h.cfg.stateDir, "E1 prefill");
  const r = await h.tools.loom_queue.execute("1", { action: "list" }, undefined, undefined, h.ctx);
  assert.equal(r.content[0].text, "[ ] q1 E1 prefill");
  await assert.rejects(h.tools.loom_queue.execute("2", { action: "done", note: "x" }, undefined, undefined, h.ctx), /no item in progress/);
  assert.equal(items(h.cfg.stateDir)[0].status, "open");
});

test("watchdog: a tool call far past its time raises long-tool once", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  try {
    const h = harness({ supervise: { longToolMin: 20 } });
    await h.fire("session_start");
    await h.fire("tool_execution_start", { toolCallId: "b1", toolName: "bash", args: { command: "python ab_l1a.py --timeout 1800" } });
    mock.timers.setTime(1_000_000 + 21 * 60_000);
    await tick();
    await tick();
    const evs = readEvents(h.cfg.stateDir);
    assert.deepEqual(evs.map((e) => e.type), ["long-tool"]);
    assert.match(evs[0].text, /bash python ab_l1a.py --timeout 1800 has been running for 2\d min/);
  } finally {
    mock.timers.reset();
  }
});

test("heartbeat: says since when the agent is idle and which tool call runs longest, for the digest's stall flags", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  try {
    const h = quietHarness();
    await h.fire("session_start");
    const beat = () => JSON.parse(fs.readFileSync(path.join(h.cfg.stateDir, "session.json"), "utf-8"));
    await tick();
    assert.equal(beat().idleSince, 1_000_000, "a session that starts idle is idle since its start");
    await h.fire("agent_start");
    h.ctx.idle = false;
    await h.fire("tool_execution_start", { toolCallId: "w", toolName: "job_status", args: {} });
    await h.fire("tool_execution_start", { toolCallId: "b", toolName: "bash", args: { command: "python bench.py" } });
    await tick();
    assert.equal(beat().idleSince, undefined);
    assert.deepEqual(beat().tool, { what: "bash python bench.py", since: 1_000_000 + 3000 }, "a job_status wait is a wait by design");
    await h.fire("tool_execution_end", { toolCallId: "b", toolName: "bash" });
    await h.fire("tool_execution_end", { toolCallId: "w", toolName: "job_status" });
    mock.timers.setTime(2_000_000);
    h.ctx.idle = true;
    await h.end("Nothing left.");
    await tick();
    assert.equal(beat().idleSince, 2_000_000);
    assert.equal(beat().tool, undefined);
  } finally {
    mock.timers.reset();
  }
});

test("stuck detector: a repeated failing call gets one steer naming the loop, then stalled if it goes on; off by config", async () => {
  const run = async (h: ReturnType<typeof harness>, n: number) => {
    for (let i = 0; i < n; i++) {
      await h.fire("tool_execution_start", { toolCallId: `c${i}`, toolName: "bash", args: { command: "make -C build" } });
      await h.fire("tool_execution_end", { toolCallId: `c${i}`, toolName: "bash", isError: true, result: { content: [{ type: "text", text: `cc: error: missing.h (pid ${i})` }] } });
    }
  };
  const h = quietHarness();
  await h.fire("session_start");
  await run(h, 3);
  assert.deepEqual(h.sent.map((m) => [m.type, m.as]), [["loom-stuck", "steer"]]);
  assert.match(h.sent[0].content, /failed 3 times in a row with the same error/);
  assert.deepEqual(h.events(), []);
  await run(h, 2);
  assert.equal(h.sent.length, 1, "one steer per loop");
  assert.deepEqual(h.events(), ["stalled"], "it went on: stalled, once");
  assert.match(readEvents(h.cfg.stateDir)[0].text, /went on after the harness named the loop/);
  const off = harness({ supervise: { keepFed: false, stuck: { enabled: false } } });
  await off.fire("session_start");
  await run(off, 5);
  assert.equal(off.sent.length, 0);
});

test("reactions: a plateau starts the scouts once per interval, and their result is an event", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const h = harness({ scout: { model: "test/flash" }, supervise: { scoutEveryH: 0, scoutCmd: "echo '3 sources, 1 leads added, 2 dropped'" } });
    await h.fire("session_start");
    emitEvent(h.cfg, "plateau", "third result in a row with the same outcome");
    await tick();
    emitEvent(h.cfg, "plateau", "again");
    await tick();
    for (let i = 0; i < 100 && !h.events().includes("scout") ; i++) await new Promise((r) => setTimeout(r, 20));
    for (let i = 0; i < 100 && h.events().filter((e) => e === "scout").length < 2; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await tick();
    }
    const scouts = readEvents(h.cfg.stateDir).filter((e) => e.type === "scout").map((e) => e.text);
    // The fake scout command echoes its arguments: the run asks the research planner first (--plan).
    assert.deepEqual(scouts, ["started the scouts: the trials have plateaued", "scouts finished: 3 sources, 1 leads added, 2 dropped --plan"]);
    assert.equal(h.sent.length, 0, "the scouts' job is not delivered to the agent; its leads arrive with trial results");
  } finally {
    mock.timers.reset();
  }
});

test("reactions: a kept change that moves the hottest kernel starts the scouts; one that does not, does not", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const h = harness({ scout: { model: "test/flash" }, supervise: { scoutEveryH: 0, scoutCmd: "true" } });
    await h.fire("session_start");
    emitEvent(h.cfg, "kept", "t5 fuse", { top: "g_moe_gu", prevTop: "g_moe_gu" });
    await tick();
    assert.equal(h.events().filter((e) => e === "scout").length, 0);
    emitEvent(h.cfg, "kept", "t6 tile", { top: "g_attn_far", prevTop: "g_moe_gu" });
    await tick();
    assert.match(readEvents(h.cfg.stateDir).find((e) => e.type === "scout")!.text, /the hottest kernel is now g_attn_far \(was g_moe_gu\)/);
  } finally {
    mock.timers.reset();
  }
});

test("overseer: woken by a configured event, its steer reaches the agent with its evidence and is recorded", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const answerFile = path.join(tmp(), "answer.json");
    fs.writeFileSync(answerFile, JSON.stringify({ action: "steer", message: "t7's q1 kernel got 24% slower though the lever only touched q4: check for a leak before closing it" }));
    const h = harness({
      supervise: { autoScout: false, overseer: { enabled: true, on: ["kept"], minIntervalMin: 0 } },
      companions: { overseer: { kind: "command", model: "fake", command: ["sh", "-c", `cat > /dev/null; cat ${answerFile}`], statePacket: false } },
    });
    await h.fire("session_start");
    emitEvent(h.cfg, "kept", "t7 lever 1a: dec_tps +1.2%", { top: "q4", prevTop: "q4" });
    await tick();
    for (let i = 0; i < 200 && !h.sent.length; i++) {
      await new Promise((r) => setTimeout(r, 50));
      await tick();
    }
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].as, "steer");
    assert.match(h.sent[0].content, /^From the overseer \(a second model reviewing progress; the user's messages, rules and queue take precedence\): t7's q1 kernel got 24% slower/);
    assert.match(readEvents(h.cfg.stateDir).at(-1)!.text, /^steered the agent: t7's q1 kernel/);
  } finally {
    mock.timers.reset();
  }
});

test("overseer: off by default; an answer without a valid action does nothing", async () => {
  const { parseOverseer } = await import("../lib/overseer.ts");
  assert.equal(resolveConfig({}, { cwd: tmp() }).supervise.overseer.enabled, false);
  assert.equal(parseOverseer("I think things are fine.").action, "none");
  assert.equal(parseOverseer('{"action": "steer", "message": ""}').action, "none");
  assert.equal(parseOverseer('{"action": "rewrite-the-kernel", "message": "x"}').action, "none");
  assert.deepEqual(parseOverseer('Sure:\n{"action": "tell-user", "message": "queue item q3 needs the write token"}'), { action: "tell-user", message: "queue item q3 needs the write token" });
});

test("an agent idle because its queue was done is woken when the user adds an item; one waiting on a question is not", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const h = quietHarness();
    await h.fire("session_start");
    await h.end("All done.");
    addItem(h.cfg.stateDir, "new work");
    await tick();
    assert.equal(h.sent.length, 1);
    assert.match(h.sent[0].content, /Start the next queue item: q1 new work/);
    await tick();
    assert.equal(h.sent.length, 1, "woken once, not on every tick");

    // A later session over a queue whose emptiness was already announced is finished too.
    const again = quietHarness();
    await again.fire("session_start");
    addItem(again.cfg.stateDir, "old");
    await again.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, again.ctx);
    await again.tools.loom_queue.execute("2", { action: "done", note: "ok" }, undefined, undefined, again.ctx);
    await again.end("done");
    await again.fire("session_start");
    await again.end("Queue status: all done.");
    assert.deepEqual(again.events(), ["queue-empty"]);
    addItem(again.cfg.stateDir, "more");
    await tick();
    assert.match(again.sent.at(-1)!.content, /Start the next queue item: q2 more/);

    const q = quietHarness();
    await q.fire("session_start");
    await q.end("Which layout should I use?");
    addItem(q.cfg.stateDir, "new work");
    await tick();
    assert.equal(q.sent.length, 0, "a question waits for the user's answer");
  } finally {
    mock.timers.reset();
  }
});

test("a blocking dialog in the pane, unanswered for half a minute, wakes the user once; a quick answer makes no noise", async () => {
  mock.timers.enable({ apis: ["setInterval", "Date"], now: 1_000_000 });
  try {
    const h = harness();
    await h.fire("session_start");
    await h.fire("ui_prompt_start", { kind: "confirm", title: "Remember this (shared with Claude Code)?" });
    mock.timers.setTime(1_000_000 + 10_000);
    await h.fire("ui_prompt_end", { kind: "confirm" });
    await tick();
    assert.deepEqual(h.events(), [], "answered within the grace period");

    await h.fire("ui_prompt_start", { kind: "confirm", title: "Remember this (shared with Claude Code)?" });
    mock.timers.setTime(Date.now() + 31_000);
    await tick();
    await tick();
    const evs = readEvents(h.cfg.stateDir);
    assert.deepEqual(evs.map((e) => e.type), ["question"]);
    assert.match(evs[0].text, /waiting on a confirm dialog in its pane: "Remember this \(shared with Claude Code\)\?"; only someone at the pane can answer it/);
  } finally {
    mock.timers.reset();
  }
});

test("standing rules are their own prompt section in every run, a restarted session's too, never a forced prompt", async () => {
  const h = harness();
  await h.fire("session_start");
  const opts = () => ({ systemPromptOptions: { selectedTools: [], toolGuidelines: {}, promptGuidelines: [], sections: {} as Record<string, string> } });
  const first = opts();
  assert.equal(await h.fire("before_agent_start", { systemPrompt: "BASE", ...first }), undefined, "nothing forced");
  assert.equal(first.systemPromptOptions.sections.standing_rules, undefined, "no rules, no section");
  addRule(h.cfg.stateDir, "list every new notes/ file in notes/INDEX");
  addRule(h.cfg.stateDir, "perf sweeps at seeded T=1.0 only");
  await h.fire("session_start");
  const a = opts();
  assert.equal(await h.fire("before_agent_start", { systemPrompt: "BASE", ...a }), undefined);
  assert.equal(a.systemPromptOptions.sections.standing_rules, "Standing rules from the user (added during the run; they stay in force):\n- list every new notes/ file in notes/INDEX\n- perf sweeps at seeded T=1.0 only");
  const b = opts();
  await h.fire("before_agent_start", { systemPrompt: "BASE", ...b });
  assert.deepEqual(b.systemPromptOptions, a.systemPromptOptions, "the same sections every run: pi patches nothing, the prompt cache holds");
});

test("a rule added mid-conversation reaches the prompt only at the next compaction (it went out as a message); a reload does not fold it, a new session does", async () => {
  const h = harness();
  await h.fire("session_start");
  const opts = () => ({ systemPromptOptions: { selectedTools: [], toolGuidelines: {}, promptGuidelines: [], sections: {} as Record<string, string> } });
  addRule(h.cfg.stateDir, "perf sweeps at seeded T=1.0 only", () => new Date(Date.now() + 1000));
  const before = opts();
  await h.fire("before_agent_start", before);
  assert.equal(before.systemPromptOptions.sections.standing_rules, undefined, "not yet: the system prompt (and the cached conversation) is unchanged");
  await h.fire("session_start", { reason: "reload" });
  const reloaded = opts();
  await h.fire("before_agent_start", reloaded);
  assert.equal(reloaded.systemPromptOptions.sections.standing_rules, undefined, "a reload keeps the conversation: still not folded");
  emitEvent(h.cfg, "compacted", "compacted with the harness summary", undefined, () => new Date(Date.now() + 2000));
  const after = opts();
  await h.fire("before_agent_start", after);
  assert.match(after.systemPromptOptions.sections.standing_rules, /- perf sweeps at seeded T=1\.0 only/, "folded at the compaction, when the cache is rebuilt anyway");
});

test("a run aborted by the harness's own compaction is not a stop: no event, no nudge (the compaction resumes the agent)", async () => {
  const { markCompacting, clearCompacting } = await import("../lib/compaction.ts");
  const h = harness();
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "q1 in progress");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  markCompacting(h.cfg.stateDir, true);
  await h.fire("agent_end", { messages: [{ role: "assistant", stopReason: "error", errorMessage: "This operation was aborted", content: [] }] });
  await h.fire("agent_settled", { aborted: true });
  assert.deepEqual(h.events(), []);
  assert.equal(h.sent.length, 0);
  clearCompacting(h.cfg.stateDir);
  await h.end("Working on it.");
  assert.equal(h.sent.at(-1)!.type, "loom-continue", "after the compaction, ends are judged as usual");
});

test("loom-pi reload: at the end of a run the harness reloads before continuing, and the reloaded runtime continues", async () => {
  const { requestReload } = await import("../lib/supervise.ts");
  const h = harness();
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "gufo B");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  requestReload(h.cfg.stateDir, new Date(), { now: true });
  await h.end("Built the fused kernel; next I measure it.");
  assert.deepEqual(h.userMessages, ["/loom-reload"]);
  assert.equal(h.sent.length, 0, "no continue before the reload");
  await h.fire("session_shutdown");
  await h.fire("session_start", { reason: "reload" });
  assert.deepEqual(h.events(), ["reloaded"]);
  assert.match(h.sent.at(-1)!.content, /^Continue toward goal q1 \(gufo B\)/);
  await h.end("still working");
  assert.equal(h.userMessages.length, 1, "one request, one reload");

  let reloaded = 0;
  await h.commands["loom-reload"].handler("", { reload: async () => void reloaded++ });
  assert.equal(reloaded, 1);
});

test("a batched reload (no --now) waits while the prompt cache is warm: the end of a busy run does not reload", async () => {
  const { requestReload, reloadPending } = await import("../lib/supervise.ts");
  const h = harness();
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "gufo B");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  requestReload(h.cfg.stateDir);
  await h.end("Built the fused kernel; next I measure it.");
  assert.deepEqual(h.userMessages, [], "no reload into a warm cache");
  assert.ok(reloadPending(h.cfg.stateDir), "still pending, for a cold moment");
  assert.match(h.sent.at(-1)!.content, /^Continue toward goal q1/);
});

test("loom-pi reload while the agent is idle: reloads at once, and does not wake it", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { requestReload } = await import("../lib/supervise.ts");
    const h = harness();
    await h.fire("session_start");
    requestReload(h.cfg.stateDir, new Date(), { now: true });
    await tick();
    assert.deepEqual(h.userMessages, ["/loom-reload"]);
    await h.fire("session_start", { reason: "reload" });
    assert.match(readEvents(h.cfg.stateDir).at(-1)!.text, /while idle/);
    assert.equal(h.sent.length, 0);
  } finally {
    mock.timers.reset();
  }
});

test("a new lead that becomes the best open candidate is announced to the agent; a locked one is not revealed", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { addLeads } = await import("../lib/leads.ts");
    const h = harness();
    await h.fire("session_start");
    addLeads(h.cfg.stateDir, [{ id: "coupled", title: "coupled DSpark proposals", idea: "Share the sampler's draw.", priority: 1, expectedGain: { metric: "dec_tps", pct: [15, 25] }, credits: [{ url: "https://x/1" }] }]);
    addLeads(h.cfg.stateDir, [{ id: "hidden", title: "some kernel tweak", idea: "Tile it.", hotspot: "g_x", credits: [{ url: "https://x/2" }] }]);
    await tick();
    await tick();
    const msgs = h.sent.map((s) => s.content).join("\n");
    assert.match(msgs, /A new lead is now the best open candidate: coupled, coupled DSpark proposals, expected \[15,25\]% on dec_tps/);
    assert.doesNotMatch(msgs, /hidden|kernel tweak/);
    assert.match(readEvents(h.cfg.stateDir).map((e) => e.text).join("\n"), /added: coupled/);
  } finally {
    mock.timers.reset();
  }
});

test("leads.announce off (research rounds replace the lead pool): a new top lead is not announced", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { addLeads } = await import("../lib/leads.ts");
    const h = harness({ leads: { announce: false } });
    await h.fire("session_start");
    addLeads(h.cfg.stateDir, [{ id: "coupled", title: "coupled DSpark proposals", idea: "Share the sampler's draw.", priority: 1, expectedGain: { metric: "dec_tps", pct: [15, 25] }, credits: [{ url: "https://x/1" }] }]);
    await tick();
    await tick();
    assert.doesNotMatch(h.sent.map((x) => x.content).join("\n"), /A new lead/);
    assert.doesNotMatch(readEvents(h.cfg.stateDir).map((e) => e.text).join("\n"), /added: coupled/);
  } finally {
    mock.timers.reset();
  }
});

test("the ranker runs when there is something new to rank, and its forecasts reorder the candidates", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { addLeads } = await import("../lib/leads.ts");
    const { latestForecasts } = await import("../lib/ranker.ts");
    const answerFile = path.join(tmp(), "rank.json");
    fs.writeFileSync(answerFile, JSON.stringify({ forecasts: [{ id: "coupled", lever: "acceptance", metric: "dec_tps", bins: [0.05, 0.1, 0.15, 0.3, 0.3, 0.1], p: 0.5, trials: 3, why: "acceptance 0.17 -> 0.45" }] }));
    const h = harness({
      supervise: { autoScout: false },
      ranker: { minIntervalMin: 0 },
      companions: { ranker: { kind: "command", model: "fake", command: ["sh", "-c", `cat > /dev/null; cat ${answerFile}`], statePacket: false, internal: true } },
    });
    await h.fire("session_start");
    addLeads(h.cfg.stateDir, [{ id: "coupled", title: "coupled proposals", idea: "Share the sampler's draw.", credits: [{ url: "https://x/1" }] }]);
    for (let i = 0; i < 200 && !latestForecasts(h.cfg.stateDir).size; i++) {
      await tick();
      await new Promise((r) => setTimeout(r, 50));
    }
    await tick();
    assert.equal(latestForecasts(h.cfg.stateDir).get("coupled")!.lever, "acceptance");
    assert.match(readEvents(h.cfg.stateDir).map((e) => e.text).join("\n"), /forecast 1 of 1 candidates; top: coupled/);
  } finally {
    mock.timers.reset();
  }
});

test("recurring research: the scouts also run every scoutEveryH hours", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const h = harness({ scout: { model: "test/flash" }, supervise: { scoutEveryH: 6, scoutCmd: "true" } });
    await h.fire("session_start");
    await tick();
    assert.match(readEvents(h.cfg.stateDir).map((e) => e.text).join("\n"), /started the scouts: the periodic research run/);
  } finally {
    mock.timers.reset();
  }
});

test("a helper process (PI_SUBAGENT_DEPTH) loads no supervisor: it cannot take the inbox or claim the session's code version", async () => {
  process.env.PI_SUBAGENT_DEPTH = "1";
  try {
    const handlers: Record<string, Function[]> = {};
    const tools: string[] = [];
    supervise({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => tools.push(t.name), registerCommand() {}, sendMessage() {}, sendUserMessage() {} } as any);
    assert.deepEqual([Object.keys(handlers), tools], [[], []]);
  } finally {
    delete process.env.PI_SUBAGENT_DEPTH;
  }
});

test("a requested reload waits while the harness compacts (a reload replaced the session under a compaction and pi crashed, 18:19)", async () => {
  const { requestReload } = await import("../lib/supervise.ts");
  const { markCompacting, clearCompacting } = await import("../lib/compaction.ts");
  const h = harness();
  await h.fire("session_start");
  addItem(h.cfg.stateDir, "gufo B");
  await h.tools.loom_queue.execute("1", { action: "start" }, undefined, undefined, h.ctx);
  requestReload(h.cfg.stateDir, new Date(), { now: true });
  markCompacting(h.cfg.stateDir, true);
  await h.end("Built the fused kernel; next I measure it.");
  assert.deepEqual(h.userMessages, [], "no reload while compacting");
  clearCompacting(h.cfg.stateDir);
  await h.end("Measured it; next the trial.");
  assert.deepEqual(h.userMessages, ["/loom-reload"], "the reload once the compaction is done");
});

test("only the agent's own session records the loaded code: a one-shot (print mode) pi in the workspace does not", async () => {
  const { readState } = await import("../lib/state.ts");
  const h = quietHarness();
  h.ctx.mode = "print";
  await h.fire("session_start");
  assert.equal(readState(h.cfg.stateDir).loaded?.session, undefined);
  h.ctx.mode = "tui";
  await h.fire("session_start");
  assert.equal(readState(h.cfg.stateDir).loaded?.session?.pid, process.pid);
});

test("never next to a compaction (the 18:19 crash): no reload while the harness compacts or within 60 s of a compaction", async () => {
  const { requestReload, reloadPending } = await import("../lib/supervise.ts");
  const h = quietHarness();
  await h.fire("session_start");
  requestReload(h.cfg.stateDir, new Date(Date.now() - 6 * 60_000), { now: true });
  // Compacting now.
  fs.writeFileSync(path.join(h.cfg.stateDir, "compacting.json"), JSON.stringify({ since: Date.now() }));
  await h.end("a step");
  assert.deepEqual(h.userMessages, []);
  // Compacted 30 s ago.
  fs.rmSync(path.join(h.cfg.stateDir, "compacting.json"));
  emitEvent(h.cfg, "compacted", "compacted with the harness summary");
  await h.end("another step");
  assert.deepEqual(h.userMessages, []);
  assert.equal(reloadPending(h.cfg.stateDir), true, "still pending, taken at the next safe run end");
});

test("keep fed per machine: three machines (local, rig2, rig3), two trials measuring, idle after a compaction -> nudged (Neon-Qwen, 2026-11-26)", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const { markCompacting, clearCompacting } = await import("../lib/compaction.ts");
    const { enqueue, takeNext } = await import("../lib/queue.ts");
    const boxes = ["rig2", "rig3"].map((name) => ({ name, host: `u@${name}`, enabled: true }));
    for (const [machines, want] of [[true, 1], [false, 0]] as const) {
      const h = harness({ boxes, commands: { perf: "perf.sh {pkg}" }, supervise: { keepFedMachines: machines } });
      await h.fire("session_start");
      for (const t of ["t5", "t6"]) {
        enqueue(h.cfg.stateDir, { frozen: { trial: t, commit: "c", tree: "x", submittedAt: new Date().toISOString() }, input: { lever: "guards" } } as any);
        takeNext(h.cfg.stateDir);
      }
      markCompacting(h.cfg.stateDir, false);
      await h.end("Submitted t6; waiting.");
      clearCompacting(h.cfg.stateDir);
      await tick();
      assert.equal(h.sent.length, want, `keepFedMachines ${machines}`);
      if (want) assert.match(h.sent[0].content, /Keep the GPU fed: prepare and submit the next candidate GPU-free while t5, t6 measure/);
    }
  } finally {
    mock.timers.reset();
  }
});
