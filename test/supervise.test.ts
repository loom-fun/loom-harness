// Supervision without a human watching the pane: inbox, standing rules, work queue, events, and the decisions taken
// when a run ends or work runs long (docs/supervision.md).
//
//   node --test test/supervise.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent, eventCursor, readEvents, waitEvents } from "../lib/events.ts";
import { addRule, formatMessage, pending, post, standingRules, take } from "../lib/inbox.ts";
import { type EndState, decideEnd, endsWithQuestion, overdue } from "../lib/supervise.ts";
import { addItem, dropItem, finishItem, formatQueue, items, moveItem, queueVersion, reopenItem, startItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

test("inbox: each message is delivered once, at its moment, oldest first", () => {
  const dir = tmp();
  const t = (s: number) => () => new Date(Date.UTC(2026, 10, 23, 12, 0, s));
  post(dir, "first", {}, t(1));
  post(dir, "urgent", { when: "now" }, t(2));
  post(dir, "after this item", { when: "after" }, t(3));
  post(dir, "second", {}, t(4));
  assert.deepEqual(take(dir, ["now"]).map((m) => m.text), ["urgent"]);
  assert.deepEqual(take(dir, ["next"]).map((m) => m.text), ["first", "second"]);
  assert.deepEqual(take(dir, ["next", "now"]), [], "nothing is delivered twice");
  assert.deepEqual(pending(dir).map((m) => m.text), ["after this item"]);
  assert.ok(fs.existsSync(path.join(dir, "inbox", "delivered")), "delivered messages are kept as a record");
  assert.match(formatMessage(take(dir, ["after"])[0]), /^Message from the user \(12:00 UTC\): after this item$/);
  assert.throws(() => post(dir, "  "), /empty/);
});

test("standing rules accumulate in order", () => {
  const dir = tmp();
  addRule(dir, "perf sweeps at seeded T=1.0 only");
  addRule(dir, "use low-level hrx ops where the lowering leaves performance");
  assert.deepEqual(standingRules(dir), ["perf sweeps at seeded T=1.0 only", "use low-level hrx ops where the lowering leaves performance"]);
});

test("queue: the user orders items, the agent works one at a time and must say why it stops", () => {
  const dir = tmp();
  addItem(dir, "long-context round");
  addItem(dir, "gufo part A", { detail: "adapt to the new layout" });
  addItem(dir, "urgent fix", { at: 0 });
  assert.deepEqual(items(dir).map((x) => x.id), ["q3", "q1", "q2"]);
  moveItem(dir, "q3", 2);
  assert.deepEqual(items(dir).map((x) => x.id), ["q1", "q2", "q3"]);

  assert.equal(startItem(dir).id, "q1", "start takes the first open item");
  assert.throws(() => startItem(dir, "q2"), /q1 \(long-context round\) is in progress/);
  assert.throws(() => finishItem(dir, "q1", "stopped", " "), /reason/);
  finishItem(dir, "q1", "done", "commit edda818, +8% at 150k");
  assert.throws(() => startItem(dir, "q1"), /already done; only the user reopens it/);
  startItem(dir, "q2");
  finishItem(dir, "q2", "stopped", "needs the new weights");
  reopenItem(dir, "q2");
  dropItem(dir, "q3");
  assert.deepEqual(formatQueue(items(dir)), ["[x] q1 long-context round (commit edda818, +8% at 150k)", "[ ] q2 gufo part A (needs the new weights)"]);
  const v = queueVersion(dir);
  startItem(dir, "q2");
  assert.equal(queueVersion(dir), v + 1);
});

test("events: appended with an index; a watcher waits for new ones of the types it wants", async () => {
  const dir = tmp();
  const cfg = resolveConfig({ workspace: dir }, { cwd: dir });
  emitEvent(cfg, "kept", "t4 kept");
  const from = eventCursor(cfg.stateDir);
  assert.equal(from, 1);
  setTimeout(() => {
    emitEvent(cfg, "compacted", "noise for this watcher");
    emitEvent(cfg, "question", "which layout?");
  }, 30);
  const got = await waitEvents(cfg.stateDir, from, { types: ["question"], timeoutMs: 2000, pollMs: 10 });
  assert.deepEqual(got.map((e) => [e.index, e.type, e.text]), [[2, "question", "which layout?"]]);
  assert.equal(readEvents(cfg.stateDir).length, 3);
  assert.deepEqual(await waitEvents(cfg.stateDir, 3, { timeoutMs: 30, pollMs: 10 }), [], "times out empty");
});

test("events: the notifier runs for the configured types with the event's text", async () => {
  const dir = tmp();
  const out = path.join(dir, "notified");
  const cfg = resolveConfig({ workspace: dir, supervise: { notify: `echo {type} {text} >> ${out}`, notifyOn: ["question"] } }, { cwd: dir });
  emitEvent(cfg, "kept", "not this one");
  emitEvent(cfg, "question", "it's the layout: old or new?");
  for (let i = 0; i < 100 && !fs.existsSync(out); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(fs.readFileSync(out, "utf-8").trim(), "question it's the layout: old or new?");
});

const end = (over: Partial<EndState> = {}): EndState => ({
  askedUser: false,
  lastText: "Lever 2 kept, committed as edda818.",
  pending: false,
  inFlight: 0,
  queue: [],
  progressMark: "a",
  idleContinues: 0,
  autoContinue: true,
  maxIdleContinues: 2,
  emptyAnnounced: false,
  ...over,
});
const q = (...st: Array<"open" | "active" | "done" | "stopped">) => st.map((status, i) => ({ id: `q${i + 1}`, title: `item ${i + 1}`, status }));

test("end of a run: continue the queue; never over a question, a pending message, a trial in flight or an interruption", () => {
  assert.equal(decideEnd(end({ queue: q("done", "open") })).kind, "continue");
  const c = decideEnd(end({ queue: q("done", "active", "open") }));
  assert.ok(c.kind === "continue" && c.item === "q2" && /Continue toward goal q2/.test(c.message));
  const s = decideEnd(end({ queue: q("open") }));
  assert.ok(s.kind === "continue" && /Start the next queue item: q1 item 1/.test(s.message));

  for (const [over, why] of [
    [{ pending: true }, /on its way/],
    [{ stopReason: "aborted" }, /interrupted/],
    [{ askedUser: true }, /asked the user/],
    [{ inFlight: 1 }, /trial result/],
  ] as const) {
    const d = decideEnd(end({ queue: q("open"), ...over }));
    assert.ok(d.kind === "none" && why.test(d.why), JSON.stringify(d));
  }
  const qn = decideEnd(end({ queue: q("open"), lastText: "Both layouts work.\nShould I switch the package to the new layout now?" }));
  assert.ok(qn.kind === "event" && qn.type === "question" && /switch the package/.test(qn.text));
  const err = decideEnd(end({ queue: q("open"), stopReason: "error", errorMessage: "429 quota" }));
  assert.ok(err.kind === "event" && err.type === "stopped");
});

test("end of a run: stalled after repeated stops without progress; queue-empty once; idle without a queue", () => {
  assert.equal(decideEnd(end({ queue: q("active"), lastMark: "a", progressMark: "a", idleContinues: 1 })).kind, "continue");
  const st = decideEnd(end({ queue: q("active"), lastMark: "a", progressMark: "a", idleContinues: 2 }));
  assert.ok(st.kind === "event" && st.type === "stalled" && /3 times in a row without progress on q1/.test(st.text));
  assert.equal(decideEnd(end({ queue: q("active"), lastMark: "a", progressMark: "b", idleContinues: 5 })).kind, "continue", "progress resets it");
  const off = decideEnd(end({ queue: q("open"), autoContinue: false }));
  assert.ok(off.kind === "event" && off.type === "idle");
  const empty = decideEnd(end({ queue: q("done", "stopped") }));
  assert.ok(empty.kind === "event" && empty.type === "queue-empty");
  assert.equal(decideEnd(end({ queue: q("done"), emptyAnnounced: true })).kind, "none");
  const idle = decideEnd(end());
  assert.ok(idle.kind === "event" && idle.type === "idle");
});

test("keep fed: one trial measuring and none queued -> one nudge to submit the next candidate; not again without progress; never over a question", () => {
  const fed = decideEnd(end({ keepFed: true, inFlight: 1, inFlightTrials: ["t44"], queuedTrials: 0, progressMark: "m1" }));
  assert.ok(fed.kind === "continue" && fed.item === "keep-fed" && /^Keep the GPU fed: prepare and submit the next candidate GPU-free while t44 measures \(loom_try queues it behind/.test(fed.message), JSON.stringify(fed));
  // The stall guard: the same progress state after a nudge waits, as before.
  const again = decideEnd(end({ keepFed: true, inFlight: 1, queuedTrials: 0, progressMark: "m1", fedMark: "m1" }));
  assert.ok(again.kind === "none" && /trial result/.test(again.why));
  assert.equal(decideEnd(end({ keepFed: true, inFlight: 1, queuedTrials: 0, progressMark: "m2", fedMark: "m1" })).kind, "continue", "progress since: nudge once more");
  // Fed enough: two in flight, or one queued behind the running one.
  for (const over of [{ inFlight: 2, queuedTrials: 0 }, { inFlight: 2, queuedTrials: 1 }, { inFlight: 1, queuedTrials: 1 }]) {
    const d = decideEnd(end({ keepFed: true, progressMark: "m1", ...over }));
    assert.ok(d.kind === "none" && /trial result/.test(d.why), JSON.stringify(over));
  }
  // keepFedMachines: hungry while fewer trials are queued or running than machines (3: local, rig2, rig3).
  for (const [inFlight, queuedTrials, want] of [[2, 1, "continue"], [2, 0, "continue"], [3, 2, "none"], [4, 3, "none"]] as const) {
    const d = decideEnd(end({ keepFed: true, machines: 3, inFlight, queuedTrials, inFlightTrials: ["t5", "t6"], progressMark: "m1" }));
    assert.equal(d.kind, want, `${inFlight} in flight, ${queuedTrials} queued, 3 machines`);
  }
  // Never over a question, an open question, a pending message; off by switch: unchanged.
  assert.equal(decideEnd(end({ keepFed: true, inFlight: 1, lastText: "Which layout should I keep?" })).kind, "event");
  assert.equal(decideEnd(end({ keepFed: true, inFlight: 1, questionOpen: true })).kind, "none");
  assert.equal(decideEnd(end({ keepFed: true, inFlight: 1, pending: true })).kind, "none");
  assert.equal(decideEnd(end({ keepFed: false, inFlight: 1 })).kind, "none");
  // Nothing in flight and nothing to do: one nudge instead of idle, then idle (or queue-empty) as before.
  const zero = decideEnd(end({ keepFed: true, progressMark: "m1" }));
  assert.ok(zero.kind === "continue" && /^Keep the GPU fed: no trial is measuring or queued/.test(zero.message));
  const idle = decideEnd(end({ keepFed: true, progressMark: "m1", fedMark: "m1" }));
  assert.ok(idle.kind === "event" && idle.type === "idle");
  // An open queue item still continues the queue, not the nudge; the agent's own job still waits.
  const item = decideEnd(end({ keepFed: true, queue: q("open") }));
  assert.ok(item.kind === "continue" && item.item === "q1");
  assert.equal(decideEnd(end({ keepFed: true, jobsRunning: ["prof"] })).kind, "none");
});

test("transient provider errors: the ladder (retry, retry small, compact, new session, stalled), quiet once it gave up; quota still stops", async () => {
  const { isTransientError, transientRung, TRANSIENT_MESSAGE, TRANSIENT_MESSAGE_1 } = await import("../lib/supervise.ts");
  for (const m of ["Provider finish_reason: content_filter", "502 Bad Gateway", "upstream request timeout", "Request timed out", "model is overloaded", "500 internal server error"]) assert.ok(isTransientError(m), m);
  for (const m of ["429 quota exceeded", "401 Unauthorized", "invalid api key", "context length exceeded", undefined]) assert.ok(!isTransientError(m), String(m));
  const err = { stopReason: "error", errorMessage: "Provider finish_reason: content_filter", retryTransient: true };
  const at = (n: number, o: Record<string, unknown> = {}) => decideEnd(end({ ...err, transientStops: Array.from({ length: n }, (_, i) => i), ...o }));
  const r1 = at(0);
  assert.ok(r1.kind === "continue" && r1.item === "transient-retry" && r1.message === TRANSIENT_MESSAGE_1);
  const r2 = at(1);
  assert.ok(r2.kind === "continue" && r2.message === TRANSIENT_MESSAGE && /do not re-print large outputs/.test(r2.message));
  const r3 = at(2);
  assert.ok(r3.kind === "escalate" && r3.step === "compact" && /3 transient provider errors in a row \(last: Provider finish_reason: content_filter\): compacting/.test(r3.text));
  const r4 = at(3);
  assert.ok(r4.kind === "escalate" && r4.step === "new-session" && /not escalating further/.test(r4.text));
  const r5 = at(4);
  assert.ok(r5.kind === "event" && r5.type === "stalled");
  assert.equal(at(4, { transientGaveUp: true }).kind, "none");
  assert.deepEqual([1, 2, 3, 4, 5].map((n) => transientRung(n, {})), ["retry", "retry-quiet", "compact", "new-session", "stalled"]);
  assert.deepEqual([3, 4].map((n) => transientRung(n, { compact: false })), ["new-session", "stalled"], "a rung that is off is skipped");
  assert.equal(transientRung(3, { compact: false, newSession: false }), "stalled");
  const off = decideEnd(end({ ...err, retryTransient: false }));
  assert.ok(off.kind === "event" && off.type === "stopped");
  const quota = decideEnd(end({ ...err, errorMessage: "429 quota" }));
  assert.ok(quota.kind === "event" && quota.type === "stopped");
});

test("transientBackoff: about 7 min first, longer after, jittered, always within 5-10 min; the episode window grows with it", async () => {
  const { backoffMs, transientWindowMs, TRANSIENT_WINDOW_MS } = await import("../lib/supervise.ts");
  const o = { enabled: true, firstMin: 7, minMin: 5, maxMin: 10 };
  const min = (n: number, r: number) => backoffMs(n, o, () => r) / 60_000;
  assert.equal(min(1, 0.5), 7);
  assert.ok(min(1, 0) >= 5.9 && min(1, 0) < 6 && min(1, 1) > 8 && min(1, 1) <= 8.1, "jittered +-15%");
  assert.equal(min(2, 0.5), 8.75);
  for (const n of [1, 2, 3, 4, 9]) for (const r of [0, 0.3, 0.7, 1]) assert.ok(min(n, r) >= 5 && min(n, r) <= 10, `${n} ${r}`);
  assert.equal(min(5, 1), 10);
  assert.equal(backoffMs(1, { ...o, firstMin: 2 }, () => 0) / 60_000, 5, "never under minMin");
  assert.equal(transientWindowMs(o), TRANSIENT_WINDOW_MS + 10 * 60_000);
  assert.equal(transientWindowMs({ ...o, enabled: false }), TRANSIENT_WINDOW_MS);
});

test("profile first: the hint leads the keep-fed and the queue continue messages; without it they are unchanged", async () => {
  const fed = decideEnd(end({ keepFed: true, inFlight: 1, queuedTrials: 0, progressMark: "m1", profileHint: "none since t41 was kept" }));
  assert.ok(fed.kind === "continue" && /^Profile first \(none since t41 was kept\): loom_profile shows where the time goes now, with a verdict per hot kernel\. Keep the GPU fed: prepare and submit the next candidate GPU-free while the running trial measures/.test(fed.message), JSON.stringify(fed));
  const c = decideEnd(end({ queue: q("active"), profileHint: "the last was 4 trials ago" }));
  assert.ok(c.kind === "continue" && /^Profile first \(the last was 4 trials ago\)[\s\S]*Continue toward goal q1/.test(c.message));
  const plain = decideEnd(end({ queue: q("active") }));
  assert.ok(plain.kind === "continue" && plain.message.startsWith("Continue toward goal q1"));
  const { profileHint } = await import("../extensions/supervise.ts");
  const champ = { label: "t41", ts: "2026-11-25T03:37:26Z" } as any;
  assert.equal(profileHint({} as any), undefined, "no champion yet: nothing to profile");
  assert.equal(profileHint({ champion: champ } as any), "no loom_profile yet");
  assert.equal(profileHint({ champion: champ, lastProfile: { at: "2026-11-25T03:00:00Z", trialSeq: 40, scenario: "dec" } } as any), "none since t41 was kept");
  assert.equal(profileHint({ champion: champ, trialSeq: 44, lastProfile: { at: "2026-11-25T04:00:00Z", trialSeq: 41, scenario: "dec" } } as any), "the last was 3 trials ago");
  assert.equal(profileHint({ champion: champ, trialSeq: 43, lastProfile: { at: "2026-11-25T04:00:00Z", trialSeq: 41, scenario: "dec" } } as any), undefined);
});

test("a question is the last lines asking, or saying blocked; a question earlier in the text is not", () => {
  assert.ok(endsWithQuestion("Done.\n**Which layout should I use?**"));
  assert.ok(endsWithQuestion("BLOCKED: no write token for the push"));
  assert.ok(!endsWithQuestion("Why was it slower? The VGPR cap.\nFixed it.\nCommitted 99b32f6.\nNext: lever 3."));
});

test("watchdog: a long tool call and a trial far past its usual time are reported once each", () => {
  const now = 100 * 60_000;
  const reported = new Set<string>();
  const tools = [{ key: "call1", what: "bash ab_l1a.py", startedMs: now - 25 * 60_000 }, { key: "call2", what: "bash ls", startedMs: now - 60_000 }];
  const trials = [{ key: "t7", what: "trial t7", startedMs: now - 40 * 60_000 }];
  const got = overdue(now, tools, trials, { longToolMin: 20, stallFactor: 2.5, typicalTrialMin: 12 }, reported);
  assert.deepEqual(got.map((x) => [x.type, x.key]), [["long-tool", "call1"], ["stalled", "t7"]]);
  assert.match(got[1].text, /running for 40 min; trials usually take 12 min/);
  for (const g of got) reported.add(g.key);
  assert.deepEqual(overdue(now, tools, trials, { longToolMin: 20, stallFactor: 2.5, typicalTrialMin: 12 }, reported), []);
  assert.deepEqual(overdue(now, [], [{ key: "t8", what: "trial t8", startedMs: now - 18 * 60_000 }], { longToolMin: 20, stallFactor: 2.5, typicalTrialMin: 4 }, new Set()), [], "a short typical trial still gets 15 minutes of slack");
});

test("an event listing is one line per event", async () => {
  const { formatEvent } = await import("../lib/events.ts");
  assert.equal(formatEvent({ index: 4, ts: "2026-11-23T20:40:12.000Z", type: "queue-empty", text: "all done.\n\n- a.txt\n- b.txt" }), "#4 2026-11-23 20:40:12 queue-empty: all done. / - a.txt / - b.txt");
});

test("reloads batch until the prompt cache is cold anyway: idle past the TTL, right after a compaction, asked for now, or after the longest wait", async () => {
  const { reloadDue, requestReload, reloadPending } = await import("../lib/supervise.ts");
  const dir = tmp();
  const t0 = Date.parse("2026-11-24T05:00:00Z");
  const base = { nowMs: t0 + 60_000, cacheTtlMin: 5, maxDelayMin: 60 };
  assert.equal(reloadDue(dir, base), undefined, "nothing requested");
  requestReload(dir, new Date(t0));
  assert.equal(reloadDue(dir, { ...base, idleSinceMs: t0 }), undefined, "idle 1 min: the cache is still warm");
  assert.equal(reloadDue(dir, { ...base, nowMs: t0 + 6 * 60_000, idleSinceMs: t0 }), "idle past the cache TTL");
  assert.equal(reloadDue(dir, { ...base, compactedAtMs: t0 + 30_000 }), "right after a compaction");
  assert.equal(reloadDue(dir, { ...base, nowMs: t0 + 61 * 60_000 }), "waited 60 min");
  requestReload(dir, new Date(t0 + 10 * 60_000));
  assert.equal(reloadDue(dir, { ...base, nowMs: t0 + 61 * 60_000 }), "waited 60 min", "a later request keeps the earliest time: one reload");
  requestReload(dir, new Date(t0 + 11 * 60_000), { now: true });
  assert.equal(reloadDue(dir, base), "asked for now");
  assert.ok(reloadPending(dir));
});

test("stall alarms from a per-trial expectation: stage and long context; no-progress and ceiling backstops; once per trial", async () => {
  const { trialExpectations, trialStalls } = await import("../lib/supervise.ts");
  const row = (perfMin: number, guardsMin: number | undefined, extra: Record<string, unknown> = {}) => ({ stages: [{ name: "build", seconds: 60 }, { name: "perf", seconds: perfMin * 60 }, ...(guardsMin ? [{ name: "guards", seconds: guardsMin * 60 }, { name: "gate", seconds: 600 }] : [])], ...extra });
  // Mostly quick rejects (perf only), some guarded wins, some long-context trials.
  const rows = [row(5, undefined), row(6, undefined), row(8, undefined), row(9, undefined), row(5, 30), row(6, 34), row(7, 38), row(6, 33), row(14, undefined, { focus: "long" }), row(16, undefined, { lever: "q12-coop-long" }), row(18, undefined, { focus: "long" }), row(15, 45, { focus: "long" }), row(16, 50, { lever: "x-long" }), row(17, 55, { focus: "long" })];
  const exp = trialExpectations(rows);
  assert.deepEqual([exp.perf, exp.full, exp.perfLong, exp.fullLong].map(Math.round), [9, 56, 18, 83]);
  const now = 10_000_000;
  const opts = { stallFactor: 2, stallNoProgressMin: 30, stallCeilingMin: 240 };
  const T = (key: string, min: number, over: Record<string, unknown> = {}) => ({ key, what: `trial ${key}`, startedMs: now - min * 60_000, progressAt: now - 60_000, ...over });
  // t68: 58 min, in its gate after 35 min of guards: no alarm (the old rule said "usually 12 min").
  assert.deepEqual(trialStalls(now, [T("t68", 58, { stage: "gate" })], exp, opts, new Set()), []);
  // In perf for 20 min (expected up to 9): stalled; a long-context trial in perf for 20 min is not.
  assert.match(trialStalls(now, [T("t70", 20, { stage: "perf" })], exp, opts, new Set())[0].text, /^trial t70 has been running for 20 min \(now perf\); trials like it up to perf usually take up to 9 min$/);
  assert.deepEqual(trialStalls(now, [T("t71", 20, { stage: "perf", long: true })], exp, opts, new Set()), []);
  // Guards past 2x the guarded expectation: stalled.
  assert.match(trialStalls(now, [T("t72", 120, { stage: "guards" })], exp, opts, new Set())[0].text, /running for 120 min \(now guards\); trials like it with guards usually take up to 56 min/);
  // Backstop: no progress line for 30 min, whatever the expectation; not while waiting for the GPU.
  assert.match(trialStalls(now, [T("t73", 40, { stage: "guards", progressAt: now - 31 * 60_000 })], exp, opts, new Set())[0].text, /has made no progress for 31 min \(stage guards\)/);
  assert.deepEqual(trialStalls(now, [T("t74", 40, { stage: "waiting for the GPU", progressAt: now - 35 * 60_000 })], exp, opts, new Set()), []);
  // Backstop: the absolute ceiling.
  assert.match(trialStalls(now, [T("t75", 241, { stage: "guards", long: true })], exp, { ...opts, stallFactor: 10 }, new Set())[0].text, /past the 240-min ceiling/);
  // Reported once.
  assert.deepEqual(trialStalls(now, [T("t70", 20, { stage: "perf" })], exp, opts, new Set(["t70"])), []);
  // No history: defaults (20 min to the end of perf, 60 with guards).
  assert.deepEqual(trialExpectations([]), { perf: 20, full: 60, perfLong: 20, fullLong: 60 });
});
