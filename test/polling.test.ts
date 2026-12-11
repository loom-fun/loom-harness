// The polling detector (lib/polling.ts, redesign F4.4): which calls only check on something, and one notice per wait
// after `turns` consecutive turns of only such checks while a job or trial runs. Off by default. No pi, no GPU.
//
//   node --test test/polling.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import jobs from "../extensions/jobs.ts";
import { JobStore } from "../lib/jobs.ts";
import { PollWatch, eventDrivenWaitNotice, isPollingCall } from "../lib/polling.ts";
import { resolveConfig } from "../lib/config.ts";
import { decideIdle } from "../lib/compaction.ts";
import { tmp } from "./helpers.ts";

const bash = (command: string) => ["bash", { command }] as const;

test("polling calls: status tools and look-only shell commands; anything that writes, builds or runs code is work", () => {
  for (const [name, args] of [
    ["job_status", {}],
    ["job_tail", { name: "p01" }],
    ["loom_status", {}],
    bash("sleep 60; ~/Projects/loom/tools/rig2 log p01t41 20"),
    bash("tail -5 run.log | grep -c done"),
    bash("timeout 40 ~/Projects/loom/tools/rig2 status 2>&1 | tail -3"),
    bash("loom-pi status && loom-pi events"),
    bash("ps aux | grep loom-serve"),
    bash("cd /tmp && ls -la"),
    ["loom_block", { on: "lane", text: "waits on native" }],
    bash("loom-pi mail inbox && loom-pi gpu status dualrig"),
    bash(`ssh -o BatchMode=yes -o LogLevel=ERROR amd@dualrig "test -f /home/rig/locks/HALT && echo HALT || echo CLEAR"`),
    bash("ssh rig3 'tail -20 /tmp/run.log'"),
    bash("ssh -o BatchMode=yes -o ConnectTimeout=5 amd@rig3 '   tail -n 4 ~/locks/safe-run.log ' 2>&1 || true"),
  ] as const) assert.equal(isPollingCall(name, args, ["rig2", "rig3"]), true, JSON.stringify(args));
  for (const [name, args] of [
    ["edit", { path: "kit/gen.py" }],
    ["loom_try", {}],
    bash("python3 kit/build.py cfg.json pkg"),
    bash("tail -5 run.log > summary.txt"),
    bash("echo $(cat x)"),
    bash("sleep 5; make -j"),
    bash("ssh rig3 'bash run_bench.sh'"),
    bash("ssh rig3 'bash run_bench.sh' 2>&1 || true"),
    bash("ssh rig3 'tail -5 run.log' || make"),
    bash("loom-pi mail send native 'gate passed'"),
    bash(""),
  ] as const) assert.equal(isPollingCall(name, args, ["rig2", "rig3"]), false, JSON.stringify(args));
});

test("a box wrapper is a look only for a configured box", () => {
  const cmd = { command: "~/tools/box-a log t41 20" };
  assert.equal(isPollingCall("bash", cmd, ["box-a"]), true);
  assert.equal(isPollingCall("bash", cmd, []), false);
  assert.equal(isPollingCall("bash", { command: "timeout 40 box-a status" }, ["box-a"]), true);
});

test("PollWatch: one notice at the 3rd all-polling turn of a wait; work resets the streak; a new wait may be told again", () => {
  const w = new PollWatch(3, ["rig2"]);
  const turn = (calls: Array<readonly [string, any]>, waiting: string[]) => {
    w.turnStart();
    for (const [n, a] of calls) w.tool(n, a);
    return w.turnEnd(waiting);
  };
  const look = [bash("rig2 log p01t41")] as const;
  assert.equal(turn([...look], ["job p01"]), undefined);
  assert.equal(turn([...look], ["job p01"]), undefined);
  assert.match(turn([...look, ["job_status", {}]], ["job p01"])!, /checked on job p01 for 3 turns in a row[\s\S]*End your turn now/);
  assert.equal(turn([...look], ["job p01"]), undefined, "once per wait");
  assert.equal(turn([["edit", {}]], ["trial t45"]), undefined, "work resets the streak");
  assert.equal(turn([...look], ["trial t45"]), undefined);
  assert.equal(turn([...look], ["trial t45"]), undefined);
  assert.match(turn([...look], ["trial t45"])!, /trial t45/, "a new wait");
  assert.equal(turn([...look], []), undefined, "nothing running: not polling");
  assert.equal(turn([], ["trial t45"]), undefined, "a turn with no calls is not counted");
});

test("the jobs extension sends the notice as a steer after 2 polling turns by default, and respects enabled: false", async () => {
  for (const enabled of [false, true]) {
    const ws = tmp("ws-");
    fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...(enabled ? {} : { jobs: { pollNudge: { enabled: false } } }) }));
    const handlers: Record<string, Function[]> = {};
    const sent: Array<{ content: string; as: string }> = [];
    jobs({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool() {}, registerCommand() {}, sendMessage: (m: any, o: any) => sent.push({ content: m.content, as: o.deliverAs }) } as any);
    const fire = async (e: string, ev: any = {}) => {
      for (const f of handlers[e] ?? []) await f(ev, { cwd: ws });
    };
    await fire("session_start");
    new JobStore(path.join(ws, ".loom-distro", "jobs")).start({ name: "bench", cmd: "sleep 5", cwd: ws });
    for (let i = 0; i < 2; i++) {
      await fire("turn_start");
      await fire("tool_execution_start", { toolName: "job_status", args: {} });
      await fire("turn_end");
    }
    assert.equal(sent.filter((s) => /checked on job bench/.test(s.content)).length, enabled ? 1 : 0);
    if (enabled) assert.equal(sent.find((s) => /checked on/.test(s.content))!.as, "steer");
    await fire("session_shutdown");
  }
});

test("Item 6 defaults: cacheTtlMin=1.5, pollNudge={enabled:true,turns:2}, decideIdle triggers on 2 min wait, eventDrivenWaitNotice formats ETA", () => {
  const cfg = resolveConfig({}, { cwd: tmp("cfg6-") });
  assert.equal(cfg.compaction.cacheTtlMin, 1.5);
  assert.deepEqual(cfg.jobs.pollNudge, { enabled: true, turns: 2 });

  // A 2-min expected wait exceeds the 1.5-min gateway cache TTL -> triggers before-wait checkpoint.
  const d = decideIdle(
    { ...cfg.compaction, enabled: true, minTurnsBetween: 0 },
    { ctxTokens: 320_000, turn: 30, lastCompactionTurn: 0, inFlight: 1, remainingMin: 2, pending: false, handoffFresh: false },
  );
  assert.equal(d.action, "checkpoint");

  assert.match(eventDrivenWaitNotice(["trial t99"], 8), /result pending \(trial t99, ETA ~8 min\); continue other work or end your turn/);
});

test("a main polling a job that runs in one of its tracks (a lane's store) is told too", async () => {
  const main = tmp("ws-");
  const lane = tmp("lane-");
  fs.writeFileSync(path.join(lane, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  fs.writeFileSync(path.join(main, "loom-distro.json"), JSON.stringify({ workspace: ".", tracks: { kernels: lane } }));
  const handlers: Record<string, Function[]> = {};
  const sent: string[] = [];
  jobs({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool() {}, registerCommand() {}, sendMessage: (m: any) => sent.push(m.content) } as any);
  const fire = async (e: string, ev: any = {}) => {
    for (const f of handlers[e] ?? []) await f(ev, { cwd: main });
  };
  await fire("session_start");
  const store = new JobStore(path.join(lane, ".loom-distro", "jobs"));
  store.start({ name: "gate", cmd: "sleep 5", cwd: lane });
  try {
    for (let i = 0; i < 2; i++) {
      await fire("turn_start");
      await fire("tool_execution_start", { toolName: "job_status", args: { track: "kernels" } });
      await fire("turn_end");
    }
    assert.equal(sent.filter((s) => /checked on job kernels\/gate/.test(s)).length, 1);
  } finally {
    await store.stop("gate", 0);
    await fire("session_shutdown");
  }
});
