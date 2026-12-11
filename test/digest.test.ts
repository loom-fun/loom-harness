// loom-pi digest (lib/digest.ts): one stable line per workspace, the events since the last look, and --changed
// printing only what moved. Files only; no pi, no GPU.
//
//   node --test test/digest.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { bucket, formatDigest, memoPath, newPosts, paneStates, projectWorkspaces, waitDigest, waitForChange, wakeReasons, workspaceDigest } from "../lib/digest.ts";
import { send } from "../lib/mail.ts";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent } from "../lib/events.ts";
import { post } from "../lib/inbox.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

function ws(name: string) {
  const dir = path.join(tmp("dg-"), name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  return resolveConfig({ workspace: "." }, { cwd: dir });
}

test("a workspace's line is stable while nothing changes, and moves when something does", () => {
  const cfg = ws("lane-a");
  const a = workspaceDigest(cfg.workspace, cfg.stateDir, 0, 1_000);
  const b = workspaceDigest(cfg.workspace, cfg.stateDir, 0, 9_000_000);
  assert.equal(a.line, b.line, "no clock readings in the line");
  assert.match(a.line, /^lane-a: session down; champion none; item none; trials - running, 0 queued; jobs -$/);
  post(cfg.stateDir, "a note", { when: "wake" });
  assert.match(workspaceDigest(cfg.workspace, cfg.stateDir, 0).line, /inbox 1 waiting$/);
});

test("--changed prints moved workspaces and new events only, then no changes", () => {
  const a = ws("lane-a");
  const b = ws("lane-b");
  const look = (memo: any) => formatDigest([a, b].map((c) => workspaceDigest(c.workspace, c.stateDir, memo[c.workspace]?.eventIndex)), memo, true);
  const first = look({});
  assert.match(first.text, /^lane-a: [\s\S]*lane-b: [\s\S]*\(0 workspaces unchanged\)$/);
  assert.equal(look(first.memo).text, "no changes in 2 workspaces");
  emitEvent(b, "kept", "t12 kept: dec_tps +3.1%");
  const third = look(first.memo);
  assert.match(third.text, /^lane-b: .*\n  \d\d:\d\d kept: t12 kept: dec_tps \+3\.1%\n\(1 workspace unchanged\)$/);
  assert.equal(look(third.memo).text, "no changes in 2 workspaces", "an event is reported once");
});

test("loom-pi digest --changed from the command line keeps its memo in the given file", () => {
  const a = ws("lane-a");
  const memo = path.join(tmp("dgm-"), "digest.json");
  const run = () => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "digest", "--changed", "--memo", memo, a.workspace], { encoding: "utf-8", env: { ...process.env } });
  const r1 = run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /^lane-a: session down/);
  assert.equal(run().stdout.trim(), "no changes in 1 workspace");
});

test("waitForChange blocks until a look finds something, or ends at the heartbeat; it never calls a model", async () => {
  let t = 0;
  const sleeps: number[] = [];
  const clock = { now: () => t, sleep: async (ms: number) => void (sleeps.push(ms), (t += ms)) };
  const looks = [undefined, undefined, "lane-a: trial t45 kept"];
  const r = await waitForChange(() => looks.shift(), { everyMs: 60_000, maxMs: 3_600_000, ...clock });
  assert.deepEqual(r, { text: "lane-a: trial t45 kept", changed: true });
  assert.deepEqual(sleeps, [60_000, 60_000]);
  t = 0;
  const quiet = await waitForChange(() => undefined, { everyMs: 60_000, maxMs: 150_000, ...clock });
  assert.deepEqual(quiet, { text: "no changes in 3 min (heartbeat)", changed: false });
});

test("newPosts: the project's posts to a role after a line, and where the next look starts", () => {
  const file = path.join(tmp("posts-"), "posts.jsonl");
  const p = (from: string, to: string[], text: string) => JSON.stringify({ ts: "2026-12-10T21:00:00.000Z", from, to, kind: "blocker", text });
  fs.writeFileSync(file, [p("ds-port", ["overseer"], "dualrig down"), p("ds-port", ["ds-perf"], "rebase")].join("\n") + "\n");
  assert.deepEqual(newPosts(file, "overseer", 0), { lines: ["post 12-10 21:00 [blocker] ds-port: dualrig down"], index: 2 });
  assert.deepEqual(newPosts(file, "overseer", 2), { lines: [], index: 2 });
  assert.deepEqual(newPosts(path.join(tmp("posts-"), "none.jsonl"), "overseer", 0), { lines: [], index: 0 });
});

test("loom-pi digest --wait sleeps through routine changes and returns at once on an actionable one", () => {
  // The old --wait woke on any change (a compaction, a job starting, the inbox count): 3 wakes in its first minute.
  const a = ws("lane-w");
  const memo = path.join(tmp("dgm-"), "digest.json");
  const env = { ...process.env, LOOM_MAIL_ROOT: tmp("mail-") };
  const run = (...extra: string[]) => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "digest", "--memo", memo, ...extra, a.workspace], { encoding: "utf-8", env });
  const r0 = run("--wait", "--heartbeat", "0");
  assert.equal(r0.status, 0, r0.stderr);
  assert.equal(r0.stdout.trim(), "nothing actionable in 0 min (1 workspace)");
  emitEvent(a, "compacted", "context 180k -> 40k");
  assert.equal(run("--wait", "0").stdout.trim(), "nothing actionable in 0 min (1 workspace, 1 routine event)", "the old --wait MIN form is the heartbeat");
  emitEvent(a, "question", "merge c36fix into main?");
  const r1 = run("--wait", "--heartbeat", "1", "--every", "1");
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /^wake: lane-w: question\nlane-w: session down; .*\n  \d\d:\d\d question: merge c36fix into main\?\n$/);
});

const T0 = Date.parse("2026-12-10T10:00:00Z");
const MIN = 60_000;

/** A job in a store: running (this process's pid, no exit file) or finished after `ranMin`. */
function job(stateDir: string, name: string, startedAt: number, ranMin?: number) {
  const dir = path.join(stateDir, "jobs");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${name}.meta`), JSON.stringify({ name, cmd: "x", cwd: "/", pid: process.pid, startedAt: new Date(startedAt).toISOString() }));
  if (ranMin !== undefined) {
    fs.writeFileSync(path.join(dir, `${name}.exit`), "0\n");
    fs.utimesSync(path.join(dir, `${name}.exit`), (startedAt + ranMin * MIN) / 1000, (startedAt + ranMin * MIN) / 1000);
  }
}

/** The session's heartbeat, as the supervisor writes it every 3 s. */
const beat = (stateDir: string, now: number, extra: Record<string, unknown> = {}) => {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "session.json"), JSON.stringify({ pid: process.pid, ts: now, ...extra }));
};

test("bucket: a threshold, then 4x and 16x; nothing below it or when off", () => {
  assert.equal(bucket(29 * MIN, 30), undefined);
  assert.equal(bucket(30 * MIN, 30), ">30m");
  assert.equal(bucket(119 * MIN, 30), ">30m");
  assert.equal(bucket(120 * MIN, 30), ">2h");
  assert.equal(bucket(9 * 60 * MIN, 30), ">8h");
  assert.equal(bucket(9 * 60 * MIN, 0), undefined);
});

test("a main's line lists its tracks' running jobs (it said jobs - while its tracks ran)", () => {
  const main = ws("main-a");
  const lane = ws("dual-gfx");
  job(lane.stateDir, "bench", T0 - 5 * MIN);
  job(main.stateDir, "build", T0 - 1 * MIN);
  const d = workspaceDigest(main.workspace, main.stateDir, 0, T0, { tracks: [{ name: "gfx", stateDir: lane.stateDir }] });
  assert.match(d.line, /; jobs build,gfx\/bench$/);
});

test("an overdue job is flagged once past max(2x its median, 30 min); the flag moves only at 4x and 16x", () => {
  const cfg = ws("lane-j");
  job(cfg.stateDir, "bench", T0);
  const at = (min: number) => workspaceDigest(cfg.workspace, cfg.stateDir, 0, T0 + min * MIN).line;
  assert.doesNotMatch(at(29), /OVERDUE/);
  assert.match(at(31), /; OVERDUE job bench \(>30m\)$/);
  assert.equal(at(31), at(100), "no clock reading: the same line until the next threshold");
  assert.match(at(121), /OVERDUE job bench \(>2h\)$/);
  // With earlier runs of 40 min, its limit is 80 min.
  const slow = ws("lane-k");
  job(slow.stateDir, "sweep-1", T0 - 300 * MIN, 40);
  job(slow.stateDir, "sweep-2", T0);
  assert.doesNotMatch(workspaceDigest(slow.workspace, slow.stateDir, 0, T0 + 70 * MIN).line, /OVERDUE/);
  assert.match(workspaceDigest(slow.workspace, slow.stateDir, 0, T0 + 81 * MIN).line, /OVERDUE job sweep-2 \(>80m\)$/);
  // A track's job too, and the thresholds come from the options.
  const main = ws("main-j");
  assert.match(workspaceDigest(main.workspace, main.stateDir, 0, T0 + 11 * MIN, { tracks: [{ name: "j", stateDir: cfg.stateDir }], thresholds: { jobOverdueMin: 10 } }).line, /OVERDUE job j\/bench \(>10m\)$/);
});

test("a block older than its threshold is STALE-BLOCK; an approval is a question, not a stale block", () => {
  const cfg = ws("lane-b");
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.stateDir, "blocked.json"), JSON.stringify({ on: "lane", from: "native", text: "needs native's gate", since: new Date(T0).toISOString() }));
  assert.doesNotMatch(workspaceDigest(cfg.workspace, cfg.stateDir, 0, T0 + 10 * MIN).line, /STALE/);
  assert.match(workspaceDigest(cfg.workspace, cfg.stateDir, 0, T0 + 45 * MIN).line, /needs native's gate; STALE-BLOCK \(>30m\)$/);
  fs.writeFileSync(path.join(cfg.stateDir, "blocked.json"), JSON.stringify({ on: "approval", text: "merge?", since: new Date(T0).toISOString() }));
  assert.doesNotMatch(workspaceDigest(cfg.workspace, cfg.stateDir, 0, T0 + 45 * MIN).line, /STALE/);
});

test("an idle agent with nothing running: a wake-up after idleWakeMin, IDLE-NO-WORK after idleMin; not while a job runs", () => {
  const cfg = ws("lane-i");
  const at = (min: number) => {
    beat(cfg.stateDir, T0 + min * MIN, { idleSince: T0 });
    return workspaceDigest(cfg.workspace, cfg.stateDir, 0, T0 + min * MIN).line;
  };
  assert.match(at(1), /^lane-i: session up; champion none/, "a moment's idle between turns is nothing");
  assert.match(at(3), /^lane-i: session up; idle, nothing running; champion none/);
  assert.doesNotMatch(at(3), /IDLE-NO-WORK/);
  assert.equal(at(3), at(14));
  assert.match(at(16), /; IDLE-NO-WORK \(>15m\)$/);
  job(cfg.stateDir, "bench", T0);
  assert.doesNotMatch(at(16), /idle|IDLE/, "a running job will wake it");
});

test("one tool call past toolMin is STUCK-TOOL; the line names the call, not the time", () => {
  const cfg = ws("lane-t");
  const at = (min: number) => {
    beat(cfg.stateDir, T0 + min * MIN, { tool: { what: "bash python ab_l1a.py --timeout 1800", since: T0 } });
    return workspaceDigest(cfg.workspace, cfg.stateDir, 0, T0 + min * MIN).line;
  };
  assert.doesNotMatch(at(10), /STUCK/);
  assert.match(at(16), /; STUCK-TOOL bash python ab_l1a\.py --timeout 1800 \(>15m\)$/);
  assert.equal(at(16), at(50));
});

test("a dialog in a lane's pane is flagged; panes are read only where a live session said which pane it is in", async () => {
  const a = ws("lane-p");
  const b = ws("lane-q");
  const c = ws("lane-r");
  const now = Date.now();
  beat(a.stateDir, now, { pane: "w1:p2" });
  beat(b.stateDir, now, { pane: "w1:p3" });
  const asked: string[] = [];
  const status = async (pane: string) => {
    asked.push(pane);
    if (pane === "w1:p3") throw new Error("herdr: no agent");
    return { state: "blocked" as const };
  };
  const states = await paneStates([a, b, c], status, now);
  assert.deepEqual(asked.sort(), ["w1:p2", "w1:p3"], "no pane known for lane-r: nothing asked");
  assert.deepEqual(states, { [a.workspace]: "blocked", [b.workspace]: undefined });
  assert.match(workspaceDigest(a.workspace, a.stateDir, 0, now, { pane: states[a.workspace] }).line, /; DIALOG \(the pane waits on a decision\)$/);
  assert.doesNotMatch(workspaceDigest(b.workspace, b.stateDir, 0, now, { pane: states[b.workspace] }).line, /DIALOG/);
});

test("waitForChange takes an async look (the pane states are read asynchronously)", async () => {
  let t = 0;
  const looks = [undefined, "lane-a: idle, nothing running"];
  const r = await waitForChange(async () => looks.shift(), { everyMs: 1000, maxMs: 10_000, now: () => t, sleep: async (ms) => void (t += ms) });
  assert.deepEqual(r, { text: "lane-a: idle, nothing running", changed: true });
});

test("loom-pi digest --wait wakes when a lane goes idle with nothing running (its heartbeat), with no herdr", () => {
  const a = ws("lane-v");
  const memo = path.join(tmp("dgm-"), "digest.json");
  const env = { ...process.env, LOOM_MAIL_ROOT: tmp("mail-") };
  const run = (...extra: string[]) => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "digest", "--memo", memo, ...extra, a.workspace], { encoding: "utf-8", env });
  beat(a.stateDir, Date.now());
  assert.match(run("--changed").stdout, /^lane-v: session up; champion none/);
  beat(a.stateDir, Date.now(), { idleSince: Date.now() - 3 * MIN });
  const r = run("--wait", "1", "--every", "1");
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^wake: lane-v: idle, nothing running\nlane-v: session up; idle, nothing running; champion none/);
});

/** A fake clock for waitDigest: sleeps move time, and `at` runs a change once time reaches it. */
function clock(start: number, changes: Array<[number, () => void]> = []) {
  let t = start;
  const due = [...changes];
  const run = () => {
    while (due.length && due[0][0] <= t) due.shift()![1]();
  };
  return {
    now: () => (run(), t),
    sleep: async (ms: number) => void (t += ms),
    get t() {
      return t;
    },
  };
}

const waitOn = (cfgs: any[], memoFile: string, c: ReturnType<typeof clock>, extra: Record<string, unknown> = {}) =>
  waitDigest({ cfgs, memoFile, heartbeatMs: 180 * MIN, everyMs: MIN, now: c.now, sleep: c.sleep, ...extra });

test("waitDigest: routine changes (a job starting, an inbox note, a compaction) never wake; the heartbeat says so in one line", async () => {
  const a = ws("lane-r");
  const memo = path.join(tmp("dgm-"), "m.json");
  const c = clock(T0, [
    [T0 + 5 * MIN, () => job(a.stateDir, "build", T0 + 5 * MIN)],
    [T0 + 6 * MIN, () => post(a.stateDir, "a note", { when: "wake" })],
    [T0 + 7 * MIN, () => emitEvent(a, "compacted", "180k -> 40k")],
    [T0 + 15 * MIN, () => fs.writeFileSync(path.join(a.stateDir, "jobs", "build.exit"), "0\n")],
  ]);
  const r = await waitOn([a], memo, c);
  assert.deepEqual(r, { text: "nothing actionable in 3 h (1 workspace, 1 routine event)", woke: false });
  assert.equal(c.t, T0 + 180 * MIN);
  // The beat consumed what it saw: the next heartbeat has nothing routine to count.
  assert.equal((await waitOn([a], memo, clock(T0 + 181 * MIN))).text, "nothing actionable in 3 h (1 workspace)");
});

test("waitDigest: a question wakes at the next look, with why on the first line, every line, and routine events counted", async () => {
  const a = ws("lane-q");
  const b = ws("lane-s");
  const memo = path.join(tmp("dgm-"), "m.json");
  const c = clock(T0, [
    [T0 + 2 * MIN, () => emitEvent(b, "compacted", "x")],
    [T0 + 3 * MIN, () => emitEvent(a, "question", "rebase onto the new champion?")],
  ]);
  const r = await waitOn([a, b], memo, c);
  assert.equal(c.t, T0 + 3 * MIN);
  assert.match(r.text, /^wake: lane-q: question\nlane-q: session down; [^\n]*\n  \d\d:\d\d question: rebase onto the new champion\?\nlane-s: session down; [^\n]*\n  \(\+1 routine: compacted 1\)$/);
  assert.equal((await waitOn([a, b], memo, clock(T0 + 4 * MIN))).woke, false, "reported once");
});

test("waitDigest: a stall flag wakes when it first appears and when it steps up 4x, not while it stays", async () => {
  const a = ws("lane-o");
  const memo = path.join(tmp("dgm-"), "m.json");
  job(a.stateDir, "bench", T0);
  const c = clock(T0);
  const r1 = await waitOn([a], memo, c);
  assert.equal(c.t, T0 + 30 * MIN);
  assert.match(r1.text, /^wake: lane-o: OVERDUE job bench \(>30m\)\n/);
  const c2 = clock(T0 + 31 * MIN);
  const r2 = await waitOn([a], memo, c2);
  assert.equal(c2.t, T0 + 120 * MIN, "nothing until 4x");
  assert.match(r2.text, /^wake: lane-o: OVERDUE job bench \(>2h\)\n/);
});

test("waitDigest: a flag that clears and comes back wakes again; a new waiter wakes on flags already standing", async () => {
  const a = ws("lane-i");
  const memo = path.join(tmp("dgm-"), "m.json");
  const idle = (since: number) => () => beat(a.stateDir, Date.now(), { idleSince: since });
  // The heartbeat file's ts is checked against the real clock (sessionAlive); idleSince against the injected one.
  idle(T0 - 10 * MIN)();
  const r1 = await waitOn([a], memo, clock(T0));
  assert.match(r1.text, /^wake: lane-i: idle, nothing running\n/, "standing flag, first look of this waiter");
  const c = clock(T0 + MIN, [
    [T0 + 2 * MIN, () => beat(a.stateDir, Date.now(), {})],
    [T0 + 4 * MIN, idle(T0 + MIN)],
  ]);
  const r2 = await waitOn([a], memo, c);
  assert.equal(c.t, T0 + 4 * MIN);
  assert.match(r2.text, /^wake: lane-i: idle, nothing running\n/);
});

test("waitDigest: each waiter has its own memo, so a cron and a watcher never hide changes from each other", async () => {
  const a = ws("lane-m");
  const cron = path.join(tmp("dgm-"), "cron.json");
  const watcher = path.join(tmp("dgm-"), "watch.json");
  await waitOn([a], cron, clock(T0), { heartbeatMs: 0 });
  await waitOn([a], watcher, clock(T0), { heartbeatMs: 0 });
  emitEvent(a, "kept", "t12 kept: dec_tps +3.1%");
  assert.match((await waitOn([a], cron, clock(T0))).text, /^wake: lane-m: kept\n/);
  assert.match((await waitOn([a], watcher, clock(T0))).text, /^wake: lane-m: kept\n/, "the cron's wake did not consume it");
  assert.equal(memoPath("/c", { role: "qwen4-overseer", mode: "wait" }), "/c/digest-qwen4-overseer-wait.json");
  assert.equal(memoPath("/c", { mode: "changed" }), "/c/digest-user-changed.json");
  assert.equal(memoPath("/c", { memo: "cron", mode: "wait" }), "/c/digest-cron.json");
  assert.equal(memoPath("/c", { memo: "/tmp/x.json", mode: "wait" }), "/tmp/x.json");
});

test("waitDigest: mail to the overseer (or its own role) wakes; mail to a lane does not; old mail is not news", async () => {
  const a = ws("lane-p");
  const root = tmp("mail-");
  const memo = path.join(tmp("dgm-"), "m.json");
  send({ from: "ds-port", to: "overseer", text: "old news" }, root, new Date(T0 - MIN));
  const mail = { root, roles: ["overseer", "qwen4-overseer"] };
  const c = clock(T0, [
    [T0 + 2 * MIN, () => send({ from: "ds-port", to: "ds-perf", text: "rebase" }, root, new Date(T0 + 2 * MIN))],
    [T0 + 5 * MIN, () => send({ from: "ds-port", to: "qwen4-overseer", text: "[blocker] dualrig down" }, root, new Date(T0 + 5 * MIN))],
  ]);
  const r = await waitOn([a], memo, c, { mail });
  assert.equal(c.t, T0 + 5 * MIN);
  assert.match(r.text, /^wake: 1 mail to overseer\/qwen4-overseer\nlane-p: [^\n]*\nmail 12-10 10:05 ds-port -> qwen4-overseer: \[blocker\] dualrig down$/);
  assert.equal((await waitOn([a], memo, clock(T0 + 6 * MIN), { mail, heartbeatMs: 0 })).woke, false);
});

test("waitDigest: a new verdict file wakes with its one line; verdicts already there when the waiter started do not", async () => {
  const a = ws("lane-v");
  const memo = path.join(tmp("dgm-"), "m.json");
  const vdir = path.join(a.stateDir, "results", "t40");
  fs.mkdirSync(vdir, { recursive: true });
  fs.writeFileSync(path.join(vdir, "verdict.json"), JSON.stringify({ verdict: "reject", summary: "old" }));
  fs.utimesSync(path.join(vdir, "verdict.json"), (T0 - 60 * MIN) / 1000, (T0 - 60 * MIN) / 1000);
  assert.equal((await waitOn([a], memo, clock(T0), { heartbeatMs: 0 })).woke, false);
  const c = clock(T0, [
    [
      T0 + 3 * MIN,
      () => {
        fs.writeFileSync(path.join(a.stateDir, "jobs", "ab-t41.verdict.json"), JSON.stringify({ verdict: "keep", summary: "dec_tps +2.4% [1.1, 3.6], gates 3/3" }));
      },
    ],
  ]);
  fs.mkdirSync(path.join(a.stateDir, "jobs"), { recursive: true });
  const r = await waitOn([a], memo, c);
  assert.match(r.text, /^wake: lane-v: 1 new verdict\n[^\n]*\n  verdict jobs\/ab-t41\.verdict\.json: keep dec_tps \+2\.4% \[1\.1, 3\.6\], gates 3\/3$/);
});

test("wakeReasons: a session going down and a new champion wake; first sight wakes only on flags; wakeOn any is the old rule", async () => {
  const d = (o: Record<string, unknown>) => ({ workspace: "/w/lane-x", line: "l", events: [], eventIndex: 0, eventTypes: [], flags: [], alive: true, champion: "c1", ...o });
  assert.deepEqual(wakeReasons(d({ alive: false }), { line: "l", eventIndex: 0, alive: true, champion: "c1", flags: [] }, []), ["lane-x: session down"]);
  assert.deepEqual(wakeReasons(d({ alive: true }), { line: "l", eventIndex: 0, alive: false, champion: "c1", flags: [] }, []), [], "coming up is not news");
  assert.deepEqual(wakeReasons(d({ champion: "t12" }), { line: "l", eventIndex: 0, alive: true, champion: "c1", flags: [] }, []), ["lane-x: new champion t12"]);
  assert.deepEqual(wakeReasons(d({ alive: false, flags: ["STALE-BLOCK (>30m)"] }), undefined, []), ["lane-x: STALE-BLOCK (>30m)"]);
  assert.deepEqual(wakeReasons(d({ eventTypes: ["compacted", "result", "result"] }), { line: "l", eventIndex: 0, alive: true, champion: "c1", flags: [] }, ["result"]), ["lane-x: result"]);
  // supervise.digest.wakeOn "any": a moved line wakes, as before.
  const any = ws("lane-any");
  fs.writeFileSync(path.join(any.workspace, "loom-distro.json"), JSON.stringify({ workspace: ".", supervise: { digest: { wakeOn: "any" } } }));
  const cfg = resolveConfig({ workspace: ".", supervise: { digest: { wakeOn: "any" } } } as any, { cwd: any.workspace });
  const memo = path.join(tmp("dgm-"), "m.json");
  await waitOn([cfg], memo, clock(T0), { heartbeatMs: 0 });
  const c = clock(T0, [[T0 + 2 * MIN, () => post(cfg.stateDir, "note", { when: "wake" })]]);
  assert.match((await waitOn([cfg], memo, c)).text, /^wake: lane-any: changed\n/);
});

test("projectWorkspaces: a project's registered pi agents and their tracks, once each; other projects and Claude agents left out", () => {
  const reg = [
    { kind: "loom-pi", project: "p1", dir: "/w/main" },
    { kind: "loom-pi", project: "p1", dir: "/w/lane-a" },
    { kind: "claude", project: "p1", dir: "/w" },
    { kind: "loom-pi", project: "p2", dir: "/w/other" },
  ];
  assert.deepEqual(projectWorkspaces(reg, "p1", (d) => (d === "/w/main" ? ["/w/lane-a", "/w/lane-b"] : [])), ["/w/main", "/w/lane-a", "/w/lane-b"]);
});

test("loom-pi digest --wait --project NAME covers the project's registered lanes, from the agent registry", () => {
  const a = ws("lane-1");
  const b = ws("lane-2");
  const reg = path.join(tmp("reg-"), "agents.json");
  fs.writeFileSync(reg, JSON.stringify({ agents: [{ name: "l1", kind: "loom-pi", project: "proj", dir: a.workspace, args: [], env: {} }, { name: "l2", kind: "loom-pi", project: "proj", dir: b.workspace, args: [], env: {} }] }));
  const memo = path.join(tmp("dgm-"), "digest.json");
  const env = { ...process.env, LOOM_MAIL_ROOT: tmp("mail-"), LOOM_AGENTS_FILE: reg };
  const run = () => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "digest", "--wait", "--heartbeat", "1", "--every", "1", "--memo", memo, "--project", "proj"], { encoding: "utf-8", env, cwd: tmp("cwd-") });
  emitEvent(b, "kept", "t3 kept");
  // First look: the waiter starts from now, so the kept event before it is not news.
  fs.mkdirSync(path.join(a.stateDir), { recursive: true });
  fs.writeFileSync(path.join(a.stateDir, "blocked.json"), JSON.stringify({ on: "approval", text: "merge?", since: new Date().toISOString() }));
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^wake: lane-1: approval: merge\?\nlane-1: [^\n]*\nlane-2: [^\n]*\n$/);
});
