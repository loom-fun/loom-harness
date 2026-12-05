// Trial spread (lib/stages.ts, lib/spread.ts): stage tasks, the owner's fan-out of guards, cancel on the first
// failure, reclaiming untaken tasks, errors elsewhere rerun here, sign agreement on the decisive metric, crash recovery.
//
//   node --test test/spread.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import type { GuardResult } from "../lib/guards.ts";
import { agreeInSign, executeTask, gatePeers, postGate, runGuardsSpread, spreadPeers } from "../lib/spread.ts";
import { markIdle } from "../lib/runnerfair.ts";
import * as S from "../lib/stages.ts";
import { tmp } from "./helpers.ts";

const ok = (name: string, gain = 0.5, metric = "dec_tps"): GuardResult => ({ name, verdict: "ok", pairs: 2, metrics: [{ metric, gainPct: gain, lowPct: -0.5, highPct: 1, verdict: "ok" }], detail: `${metric} ${gain}% ok` });
const guard = (name: string) => ({ name, command: "x", marginPct: 2, pairs: 2 });

function world(spread = true) {
  const sd = tmp("spread-");
  const cfg = resolveConfig({ trial: { spread: { enabled: spread } } }, { cwd: "/" });
  return { sd, cfg };
}

test("the queue: post, take (never its own trial's when it is cancelled), reclaim, finish, recover a dead runner's task", () => {
  const { sd } = world();
  const base = { trial: "t9", kind: "guard" as const, owner: "rig2", champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t9", src: "s", hash: "h" }, postedAt: "" };
  S.postTask(sd, { ...base, id: "a", guard: "long" });
  S.postTask(sd, { ...base, id: "b", guard: "c4" });
  assert.equal(S.takeTask(sd, (t) => t.guard === "c4", 111)?.id, "b");
  assert.equal(S.taskState(sd, "b"), "running");
  assert.equal(S.reclaimTask(sd, "a", 222)?.id, "a");
  assert.equal(S.reclaimTask(sd, "a", 333), undefined, "taken once");
  // b's runner died: back to the queue.
  assert.deepEqual(S.recoverTasks(sd, new Set(["t9"]), (pid) => pid === 222), ["requeued b (its runner is gone)"]);
  assert.equal(S.taskState(sd, "b"), "queued");
  S.cancelTrial(sd, "t9");
  assert.equal(S.takeTask(sd, () => true, 111), undefined, "a cancelled trial's tasks are not taken");
  S.finishTask(sd, { id: "a", trial: "t9", machine: "rig2", result: ok("long"), at: "" });
  assert.equal(S.taskResult(sd, "a")?.machine, "rig2");
  // The trial is no longer in flight: everything of it goes.
  S.recoverTasks(sd, new Set(), () => true);
  assert.equal(S.taskState(sd, "a"), "gone");
  assert.equal(S.isCancelled(sd, "t9"), false);
});

test("fan-out: the most expensive guards go to idle machines, the owner runs the cheap ones, results name their machine", async () => {
  const { sd, cfg } = world();
  const ran: string[] = [];
  const costs = { primary: 10, long: 300, c4: 100 };
  // A peer on rig3 takes and runs its task while the owner runs its own guards.
  const runLocal = async (gs: Array<{ name: string }>) => {
    for (const t of S.queuedTasks(sd)) {
      const got = S.takeTask(sd, (x) => x.id === t.id, 999)!;
      await executeTask(sd, got, "rig3", [guard("long"), guard("c4")], async (g) => [ok(g.name, 1.2)]);
    }
    ran.push(...gs.map((g) => g.name));
    return gs.map((g) => ok(g.name));
  };
  const r = await runGuardsSpread({ sd, cfg, trial: "t9", me: "rig2", input: {}, task: { champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t9", src: "s", hash: "h" } }, calibrated: () => true, runLocal, costs, peers: () => ["rig3"], sleep: async () => {} }, [guard("long"), guard("c4"), guard("primary")]);
  assert.deepEqual(ran, ["primary", "c4"], "cheapest here");
  assert.deepEqual(r.placement, { primary: "rig2", c4: "rig2", long: "rig3" });
  assert.match(r.results.find((x) => x.name === "long")!.detail, /^on rig3: /);
  assert.ok(r.results.every((x) => x.verdict === "ok"));
  assert.equal(S.queuedTasks(sd).length, 0, "nothing left behind");
});

test("fan-out: an untaken task is reclaimed and run here; an error on another machine is rerun here; off and no peers run all here", async () => {
  const { sd, cfg } = world();
  const base = { sd, cfg, trial: "t9", me: "local", input: {}, task: { champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t9", src: "s", hash: "h" } }, calibrated: () => true, sleep: async () => {} };
  const here: string[] = [];
  const r1 = await runGuardsSpread({ ...base, peers: () => ["rig2"], runLocal: async (gs) => (here.push(...gs.map((g) => g.name)), gs.map((g) => ok(g.name))) }, [guard("a"), guard("b")]);
  assert.deepEqual(here, ["a", "b"], "b was posted, nobody took it, so it ran here");
  assert.equal(r1.placement.b, "local");
  // The peer could not run it (an error there): rerun here, said so.
  const r2 = await runGuardsSpread({ ...base, trial: "t10", peers: () => ["rig2"], runLocal: async (gs) => {
    for (const t of S.queuedTasks(sd)) await executeTask(sd, S.takeTask(sd, (x) => x.id === t.id, 999)!, "rig2", [], async () => []);
    return gs.map((g) => ok(g.name));
  } }, [guard("a"), guard("b")]);
  assert.match(r2.results.find((x) => x.name === "b")!.detail, /run here: on rig2 it failed to run: no guard b on rig2/);
  const all: string[] = [];
  await runGuardsSpread({ ...base, trial: "t11", input: { spread: "off" }, peers: () => ["rig2"], runLocal: async (gs) => (all.push(...gs.map((g) => g.name)), gs.map((g) => ok(g.name))) }, [guard("a"), guard("b")]);
  assert.deepEqual(all, ["a", "b"]);
  assert.equal(S.queuedTasks(sd).length, 0);
});

test("the first failure cancels the trial's other tasks; a decisive metric that fell on another machine fails its guard", async () => {
  const { sd, cfg } = world();
  const r = await runGuardsSpread({ sd, cfg, trial: "t9", me: "local", input: {}, task: { champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t9", src: "s", hash: "h" } }, calibrated: () => true, peers: () => ["rig2"], sleep: async () => {},
    runLocal: async (gs) => gs.map((g) => ({ ...ok(g.name), verdict: "regressed" as const })) }, [guard("a"), guard("b")]);
  assert.equal(r.results[0].verdict, "regressed");
  assert.equal(S.isCancelled(sd, "t9"), true, "the peer's guard stops at its next pair");
  assert.equal(S.taskState(sd, "t9-1-b"), "gone");
  const fell = agreeInSign(ok("long", -0.3, "dec64k_tps"), "dec64k_tps", "rig3");
  assert.equal(fell.verdict, "regressed");
  assert.match(fell.detail, /the win on dec64k_tps was not reproduced on rig3: -0\.30%/);
  assert.equal(agreeInSign(ok("long", 0.2, "dec64k_tps"), "dec64k_tps", "rig3").verdict, "ok");
});

test("speculative gate: posted only with an idle peer; its result is used when back; untaken it runs here; preempted or cancelled it stops", async () => {
  const { postGate, awaitGate, runGateHere } = await import("../lib/spread.ts");
  const sd = tmp("gate-");
  const cfg = resolveConfig({ commands: { build: "b", gate: "echo gate {pkg}" }, trial: { spread: { enabled: true } } }, { cwd: "/" });
  (cfg as any).stateDir = sd;
  const task = { champPkg: "c", trialPkg: "/p/t9", env: {}, vars: { label: "t9", src: "s", hash: "h" } };
  assert.equal(postGate({ sd, cfg, trial: "t9", me: "local", input: {}, task, peers: () => [] }), undefined, "no idle machine: not posted");
  const id = postGate({ sd, cfg, trial: "t9", me: "local", input: {}, task, peers: () => ["rig3"] })!;
  assert.equal(id, "t9-gate");
  // A peer takes it and finishes; the owner uses that run.
  const t = S.takeTask(sd, (x) => x.kind === "gate", 999)!;
  const fake = (code: number) => () => ({ done: Promise.resolve({ code, stdout: '{"verdict": "PASS"}', stderr: "" }), kill: () => {} });
  assert.equal(await runGateHere({ cfg, t, machine: "rig3", wantsMachine: () => false, spawnShell: fake(0) }), "done");
  let here = 0;
  const runHere = async () => (here++, { code: 0, stdout: "here", stderr: "" });
  const got = await awaitGate(sd, id, runHere, { sleep: async () => {} });
  assert.equal(got.machine, "rig3");
  assert.equal(got.stdout, '{"verdict": "PASS"}');
  assert.equal(here, 0);
  // Untaken: dropped and run here.
  const id2 = postGate({ sd, cfg, trial: "t10", me: "local", input: {}, task: { ...task, vars: { ...task.vars, label: "t10" } }, peers: () => ["rig3"] })!;
  assert.equal((await awaitGate(sd, id2, runHere, { sleep: async () => {} })).stdout, "here");
  assert.equal(S.taskState(sd, id2), "gone");
  // Preempted by a trial for that machine: killed and back in the queue. Cancelled: killed and dropped.
  postGate({ sd, cfg, trial: "t11", me: "local", input: {}, task, peers: () => ["rig3"] });
  const t3 = S.takeTask(sd, (x) => x.trial === "t11", 999)!;
  let killed = 0;
  let finish: (v: { code: number; stdout: string; stderr: string }) => void = () => {};
  const slow = () => ({ done: new Promise<{ code: number; stdout: string; stderr: string }>((r) => (finish = r)), kill: () => (killed++, finish({ code: 143, stdout: "", stderr: "" })) });
  assert.equal(await runGateHere({ cfg, t: t3, machine: "rig3", wantsMachine: () => true, spawnShell: slow, pollMs: 10 }), "preempted");
  assert.equal(killed, 1);
  assert.equal(S.taskState(sd, "t11-gate"), "queued");
  const t4 = S.takeTask(sd, (x) => x.trial === "t11", 999)!;
  S.cancelTrial(sd, "t11");
  assert.equal(await runGateHere({ cfg, t: t4, machine: "rig3", wantsMachine: () => false, spawnShell: slow, pollMs: 10 }), "cancelled");
  assert.equal(S.taskResult(sd, "t11-gate")?.result.detail, "cancelled");
});

test("status shows each trial's stage tasks and where they run; a task the owner stops waiting for raises a stall alarm", async () => {
  const sd = tmp("stage-status-");
  const base = { trial: "t96", kind: "guard" as const, owner: "rig2", champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t96", src: "s", hash: "h" }, postedAt: "" };
  S.postTask(sd, { ...base, id: "a", guard: "long" });
  S.postTask(sd, { ...base, id: "b", guard: "c4" });
  S.takeTask(sd, (t) => t.id === "a", process.pid, "rig3");
  const lines = S.stageLines(sd, Date.now() + 12 * 60_000);
  assert.deepEqual(lines, ["stage tasks of t96: c4 queued, long@rig3 12 min"]);
  // The owner waited past maxWaitMin for a running task: alarm, then it runs the guard itself.
  const cfg = resolveConfig({ trial: { spread: { enabled: true } } }, { cwd: "/" });
  const stalls: string[] = [];
  let clock = 0;
  const r = await runGuardsSpread({ sd, cfg, trial: "t97", me: "local", input: {}, task: { champPkg: "c", trialPkg: "t", env: {}, vars: { label: "t97", src: "s", hash: "h" } }, calibrated: () => true, peers: () => ["rig3"], maxWaitMin: 1, now: () => clock, sleep: async () => void (clock += 30_000), onStall: (t) => stalls.push(t),
    runLocal: async (gs) => {
      for (const t of S.queuedTasks(sd).filter((x) => x.trial === "t97")) S.takeTask(sd, (x) => x.id === t.id, process.pid, "rig3");
      return gs.map((g) => ok(g.name));
    } }, [guard("a"), guard("b")]);
  assert.equal(stalls.length, 1);
  assert.match(stalls[0], /^t97 guard b: its stage task on another machine ran past 1 min/);
  assert.match(r.results.find((x) => x.name === "b")!.detail, /run here: its task on another machine took too long/);
});

test("postGate offloads timing-free gate to idle local runner even when trial.localTimed=false and focusBoxes=['rig3']", () => {
  const sd = tmp("gate-local-offload-");
  const cfg = resolveConfig(
    {
      commands: { gate: "gate.py {pkg}" },
      boxes: [{ name: "rig3", host: "user@rig3", workspace: "/r/ws", enabled: true }],
      trial: {
        localTimed: false,
        focusBoxes: { long: ["rig3"], longprefill: ["rig3"] },
        spread: { enabled: true },
      },
    },
    { cwd: sd },
  );
  // Local spread worker is alive and idle; rig3 is running a focus=long trial!
  markIdle(sd, "local", Date.now());

  // Timed guards MUST still reject local (localTimed=false + focusBoxes=['rig3'])!
  const guardPeers = spreadPeers({ sd, cfg, me: "rig3", input: { focus: "long" }, calibrated: () => true });
  assert.deepEqual(guardPeers, [], "local must NOT accept timed guards when localTimed=false");

  // Timing-free correctness gates MUST select local and post the task!
  const gPeers = gatePeers({ sd, cfg, me: "rig3", input: { focus: "long" } });
  assert.deepEqual(gPeers, ["local"], "local MUST accept timing-free spread gates even under localTimed=false & focusBoxes=['rig3']");

  const id = postGate({
    sd,
    cfg,
    trial: "t240",
    me: "rig3",
    input: { focus: "long" },
    task: { champPkg: "/c", trialPkg: "/t", env: {}, vars: { label: "t240", src: "/s", hash: "abc" } },
  });
  assert.equal(id, "t240-gate");
  assert.equal(S.taskState(sd, "t240-gate"), "queued");
});
