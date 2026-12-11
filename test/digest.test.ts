// loom-pi digest (lib/digest.ts): one stable line per workspace, the events since the last look, and --changed
// printing only what moved. Files only; no pi, no GPU.
//
//   node --test test/digest.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { bucket, formatDigest, newPosts, paneStates, waitForChange, workspaceDigest } from "../lib/digest.ts";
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

test("loom-pi digest --wait returns at once with what moved, and with the heartbeat when nothing does", () => {
  const a = ws("lane-w");
  const memo = path.join(tmp("dgm-"), "digest.json");
  const env = { ...process.env, LOOM_MAIL_ROOT: tmp("mail-") };
  const run = (...extra: string[]) => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "digest", "--memo", memo, ...extra, a.workspace], { encoding: "utf-8", env });
  const r1 = run("--wait", "1", "--every", "1");
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /^lane-w: session down/);
  const r2 = run("--wait", "0");
  assert.equal(r2.stdout.trim(), "no changes in 0 min (heartbeat)");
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
  assert.match(r.stdout, /^lane-v: session up; idle, nothing running; champion none/);
});
