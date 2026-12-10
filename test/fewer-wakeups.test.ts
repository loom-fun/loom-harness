// Fewer worker wake-ups from jobs (harness_tasks/cost_savings_20261125.md item 1): job completions coalesced within a
// window, never an urgent one; job_status can wait for a job instead of being polled turn after turn.
//
//   node --test test/fewer-wakeups.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { JobCoalescer, type JobMessage, formatStillRunning, urgentJob } from "../lib/jobcoalesce.ts";
import { JobStore } from "../lib/jobs.ts";
import { tmp } from "./helpers.ts";

const job = (name: string, over: Partial<JobMessage> = {}): JobMessage => ({ name, state: "done", exitCode: 0, customType: "loom-job", content: `Job finished: ${name}`, cmd: `python ${name}.py`, ...over });

test("urgent completions are never held: a failure, a non-zero exit, a GPU or box job", () => {
  assert.equal(urgentJob(job("a")), false);
  assert.equal(urgentJob(job("a", { state: "failed" })), true);
  assert.equal(urgentJob(job("a", { exitCode: 2 })), true);
  assert.equal(urgentJob(job("a", { gpu: true })), true);
  assert.equal(urgentJob(job("a", { cmd: "node launch.mjs gpu run local --priority other -- bench.sh" })), true);
  assert.equal(urgentJob(job("a", { cmd: "node scripts/box-job.mjs ws rig2 'bench'" })), true);
});

test("coalescing: clean CPU completions wait (up to the window) while other jobs run; an urgent one goes within 12 s and takes them along", () => {
  const c = new JobCoalescer(60);
  const t0 = 1_000_000;
  assert.deepEqual(c.step(t0, [job("lint")], 2), [], "held: two other jobs still run");
  assert.deepEqual(c.step(t0 + 20_000, [job("report")], 1), [], "held: within 60 s, one still runs");
  // A GPU job ends: it is not delayed, and the held ones ride along in the same wake-up.
  const out = c.step(t0 + 25_000, [job("bench", { gpu: true })], 0);
  assert.equal(out.length, 1);
  assert.match(out[0].content, /^3 jobs finished:\n\nJob finished: lint\n\n---\n\nJob finished: report\n\n---\n\nJob finished: bench$/);
  assert.equal(c.waiting, 0);
  // A failure waits 12 s for others ending with it (a box halt fails several at once), then goes, together.
  assert.deepEqual(c.step(t0 + 30_000, [job("x", { state: "failed" })], 3), [], "a burst may follow");
  assert.deepEqual(c.step(t0 + 35_000, [job("y", { state: "failed" })], 2), []);
  assert.equal(c.step(t0 + 42_000, [], 2)[0].name, "x, y", "one wake-up for the burst");
  // The window: held at most 60 s.
  assert.deepEqual(c.step(t0 + 40_000, [job("a")], 1), []);
  assert.deepEqual(c.step(t0 + 99_000, [], 1), []);
  assert.equal(c.step(t0 + 100_000, [], 1)[0].name, "a", "sent when the window ends");
  // Nothing else running: nothing to wait for.
  assert.equal(c.step(t0 + 200_000, [job("b")], 0)[0].name, "b");
  // windowS 0 (or coalescing off): every completion at once.
  assert.equal(new JobCoalescer(0).step(t0, [job("c")], 5).length, 1);
});

async function jobsExtension(ws: string, pending: () => boolean, config: Record<string, unknown> = {}, busy = true) {
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...config }));
  // A trial running on the only machine (local): no machine is idle, so a wait is not cut short for that.
  if (busy) {
    fs.mkdirSync(path.join(ws, ".loom-distro", "running"), { recursive: true });
    fs.writeFileSync(path.join(ws, ".loom-distro", "running", "t1.json"), "{}");
    fs.writeFileSync(path.join(ws, ".loom-distro", "state.json"), JSON.stringify({ busy: "t1 x" }));
  }
  const tools: Record<string, any> = {};
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, events: { on() {}, emit() {} } };
  (await import("../extensions/jobs.ts")).default(pi);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  const ctx = { cwd: ws, hasPendingMessages: pending };
  return { tools, ctx, stop: async () => { for (const f of handlers.session_shutdown ?? []) await f({}, {}); } };
}

test("job_status wait: returns when the job ends (and its completion is not announced again); returns early when a message waits", async () => {
  const ws = tmp("ws-");
  let pending = false;
  const x = await jobsExtension(ws, () => pending);
  const store = new JobStore(path.join(ws, ".loom-distro", "jobs"));
  try {
    store.start({ name: "short", cmd: "sleep 2; echo done-short", cwd: ws });
    const t0 = Date.now();
    const r = await x.tools.job_status.execute("id", { name: "short", wait: 30 }, undefined, undefined, x.ctx);
    assert.ok(Date.now() - t0 < 10_000);
    assert.match(r.content[0].text, /short.*done/s);
    assert.match(r.content[0].text, /done-short/);
    assert.ok(!store.takeFinished().some((s) => s.name === "short"), "seen by job_status: no second wake-up for it");
    store.start({ name: "long", cmd: "sleep 60", cwd: ws });
    setTimeout(() => (pending = true), 1500); // a trial result (or any message) arrives for the worker
    const t1 = Date.now();
    const e = await x.tools.job_status.execute("id", { name: "long", wait: 300 }, undefined, undefined, x.ctx);
    assert.ok(Date.now() - t1 < 8000, "returned early");
    assert.match(e.content[0].text, /stopped waiting: a message is waiting for you/);
    const ac = new AbortController();
    pending = false;
    setTimeout(() => ac.abort(), 1000);
    const a = await x.tools.job_status.execute("id", { name: "long", wait: 300 }, ac.signal, undefined, x.ctx);
    assert.match(a.content[0].text, /long.*running/s, "cancelled: answers with the state");
  } finally {
    await store.stop("long");
    await x.stop();
  }
});

test("job_status waits by default (jobs.defaultWaitS); any wait returns at once, once per 10 min, while a machine idles with nothing queued", async () => {
  const ws = tmp("ws-");
  const x = await jobsExtension(ws, () => false, { jobs: { defaultWaitS: 30 } }, false);
  const store = new JobStore(path.join(ws, ".loom-distro", "jobs"));
  try {
    store.start({ name: "j", cmd: "sleep 3; echo done-j", cwd: ws });
    const t0 = Date.now();
    const r = await x.tools.job_status.execute("id", { name: "j" }, undefined, undefined, x.ctx);
    assert.ok(Date.now() - t0 < 2000, "returned at once");
    assert.match(r.content[0].text, /stopped waiting: local idle, nothing queued: submit before waiting/);
    // Reminded once: the next status (no wait given) waits by default until the job ends.
    const s = await x.tools.job_status.execute("id", { name: "j" }, undefined, undefined, x.ctx);
    assert.match(s.content[0].text, /done-j/);
  } finally {
    await x.stop();
  }
});

test("a job the agent stopped, or saw end cleanly in a listing, brings no message of its own; a failure still does", async () => {
  const ws = tmp("ws-");
  const x = await jobsExtension(ws, () => false, {}, false);
  const store = new JobStore(path.join(ws, ".loom-distro", "jobs"));
  try {
    store.start({ name: "server", cmd: "sleep 30", cwd: ws });
    store.start({ name: "lint", cmd: "true", cwd: ws });
    store.start({ name: "build", cmd: "exit 3", cwd: ws });
    for (let i = 0; i < 50 && store.list().some((j) => j.name !== "server" && j.state === "running"); i++) await new Promise((r) => setTimeout(r, 100));
    await x.tools.job_stop.execute("id", { name: "server" });
    const r = await x.tools.job_status.execute("id", {}, undefined, undefined, x.ctx);
    assert.match(r.content[0].text, /lint/);
    assert.deepEqual(store.takeFinished().map((j) => j.name), ["build"], "only the failure is still to be announced");
  } finally {
    await x.stop();
  }
});

test("a job message ends with what else runs", () => {
  const now = Date.parse("2026-12-10T22:00:00Z");
  assert.equal(formatStillRunning([], now), "\n\nNo other job is running.");
  assert.equal(formatStillRunning([{ name: "bench", startedAt: "2026-12-10T21:48:00Z" }, { name: "kernels/gate", startedAt: "2026-12-10T21:59:40Z" }], now), "\n\nStill running: bench (12 min), kernels/gate (0 min). Each one's end will wake you.");
});
