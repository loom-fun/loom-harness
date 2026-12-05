// Pause and resume: holding work, the checkpoint, the budget clock, what changed while paused, re-anchoring the
// champion, and handing the session back. Fake perf commands and a fake pi; no GPU.
//
//   node --test test/pause.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { mock, test } from "node:test";
import supervise from "../extensions/supervise.ts";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { readEvents } from "../lib/events.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { heartbeat, pauseRun, readPause, resumeRun } from "../lib/pause.ts";
import { enqueue, queued, running, takeNext } from "../lib/queue.ts";
import { budgetLeftMin, readState, updateState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { addItem, startItem } from "../lib/workqueue.ts";
import { tmp } from "./helpers.ts";

const quiet = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };

function world(raw: Record<string, unknown> = {}) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...raw }));
  const cfg = resolveConfig({ workspace: ".", ...raw }, { cwd: ws });
  const store = new JobStore(path.join(cfg.stateDir, "jobs"));
  const started: string[] = [];
  const deps = { run: defaultRunner, store, probe: quiet, startRunner: () => void started.push("runner") };
  return { ws, cfg, store, deps, started, ledger: new Ledger(cfg.ledgerPath) };
}

test("with no session running, pause takes effect at once: work is refused, the budget clock stops", async () => {
  const w = world();
  updateState(w.cfg.stateDir, (s) => {
    s.budget = { startedAt: new Date(Date.now() - 60 * 60_000).toISOString(), totalMin: 120 };
  });
  const out = await pauseRun(w.cfg, w.deps, { reason: "machine needed" });
  assert.match(out, /^paused \(no session is running here\)/);
  assert.equal(readPause(w.cfg.stateDir)!.phase, "paused");
  assert.deepEqual(readEvents(w.cfg.stateDir).map((e) => e.type), ["paused"]);
  const left = budgetLeftMin(readState(w.cfg.stateDir), Date.now() + 5 * 60 * 60_000);
  assert.ok(Math.abs(left! - 60) < 1, `the paused hours do not count: ${left}`);
  const r = await loomTry({ cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: undefined as any, probe: quiet }, { lever: "x" });
  assert.match(r.summary, /^Not started: the user paused the run \(machine needed\)/);
  assert.match(await pauseRun(w.cfg, w.deps), /^Already paused/);
});

test("pause --now stops the running trial and puts it back at the head of the queue", async () => {
  const w = world();
  const item = (n: number) => ({ frozen: { trial: `t${n}`, hash: `h${n}`, commit: "c", env: {}, submittedAt: "x" }, input: { lever: `l${n}` } });
  enqueue(w.cfg.stateDir, item(4));
  enqueue(w.cfg.stateDir, item(5));
  takeNext(w.cfg.stateDir);
  updateState(w.cfg.stateDir, (s) => {
    s.measuring = { trial: "t4", stage: "perf", since: new Date().toISOString() };
  });
  const out = await pauseRun(w.cfg, w.deps, { now: true });
  assert.match(out, /stopped t4 and put it back at the head of the queue/);
  assert.deepEqual(running(w.cfg.stateDir), []);
  assert.deepEqual(queued(w.cfg.stateDir).map((i) => i.frozen.trial), ["t4", "t5"]);
  assert.equal(readState(w.cfg.stateDir).measuring, undefined);
});

function fakePi(ws: string) {
  const handlers: Record<string, Function[]> = {};
  const sent: Array<{ type: string; content: string; as: string }> = [];
  const compactions: any[] = [];
  const pi: any = {
    on: (e: string, fn: Function) => (handlers[e] ??= []).push(fn),
    registerTool() {},
    registerCommand() {},
    sendMessage: (m: any, o: any) => sent.push({ type: m.customType, content: m.content, as: o.deliverAs }),
    sendUserMessage() {},
  };
  supervise(pi);
  const ctx: any = { cwd: ws, isIdle: () => true, hasPendingMessages: () => false, compact: (o: any) => compactions.push(o) };
  const fire = async (e: string, ev: any = {}) => {
    for (const fn of handlers[e] ?? []) await fn(ev, ctx);
  };
  return { sent, compactions, fire };
}

const tick = async () => {
  mock.timers.tick(3000);
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

test("a running session checkpoints, compacts and holds; resume hands it the message with its handoff", async () => {
  mock.timers.enable({ apis: ["setInterval"] });
  try {
    const w = world();
    const pi = fakePi(w.ws);
    await pi.fire("session_start");
    heartbeat(w.cfg.stateDir);
    addItem(w.cfg.stateDir, "gufo B");
    startItem(w.cfg.stateDir);
    assert.match(await pauseRun(w.cfg, w.deps, { reason: "driver update" }), /^pause requested/);
    await tick();
    assert.equal(pi.sent[0].as, "steer");
    assert.match(pi.sent[0].content, /^The user is pausing the run \(driver update\)\. Do not start new work/);
    assert.equal(readPause(w.cfg.stateDir)!.phase, "checkpointing");

    recordNote(w.ledger, { kind: "handoff", text: "Was fusing the gate/up epilogue; next: 1) rebuild 2) loom_try focus decode 3) profile." });
    await pi.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Handoff written." }] }] });
    await pi.fire("agent_settled", { aborted: false });
    assert.equal(pi.compactions.length, 1);
    pi.compactions[0].onComplete({});
    assert.equal(readPause(w.cfg.stateDir)!.phase, "paused");

    // Held: no auto-continue although an item is in progress.
    await pi.fire("agent_end", { messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "ok" }] }] });
    await pi.fire("agent_settled", { aborted: false });
    await tick();
    assert.equal(pi.sent.length, 1);

    const r = await resumeRun(w.cfg, w.deps);
    assert.equal(r.relaunch, false);
    assert.match(r.text, /The run is resumed after a pause of \d+ min \(driver update\)\.\nNothing changed on this machine while paused\.\nIn progress: q1 gufo B\.\nYour handoff:\nWas fusing the gate\/up epilogue/);
    heartbeat(w.cfg.stateDir);
    await tick();
    assert.equal(pi.sent.at(-1)!.type, "loom-resume");
    assert.equal(readPause(w.cfg.stateDir), undefined);
    assert.deepEqual(readEvents(w.cfg.stateDir).map((e) => e.type), ["paused", "resumed"]);
  } finally {
    mock.timers.reset();
  }
});

test("resume: a change while paused re-measures the champion; drift beyond the floor updates its numbers", async () => {
  const w = world({ commands: { perf: `echo '{"dec_tps": 46.0}'` }, measure: { primary: ["dec_tps"] } });
  updateState(w.cfg.stateDir, (s) => {
    s.champion = { label: "t6", hash: "h", pkg: w.ws, metrics: { dec_tps: 49.22 }, ts: "x" } as any;
  });
  await pauseRun(w.cfg, w.deps);
  fs.writeFileSync(path.join(w.ws, "loom-distro.json"), JSON.stringify({ workspace: ".", commands: { perf: `echo '{"dec_tps": 46.0}'` }, measure: { primary: ["dec_tps"] }, noiseFloorPct: 1 }));
  const r = await resumeRun(w.cfg, w.deps);
  assert.match(r.text, /Changed while paused: loom-distro\.json changed\./);
  assert.match(r.text, /Re-measured the champion: dec_tps -6\.54% against its stored numbers: this machine has moved \(dec_tps\)/);
  assert.equal(readState(w.cfg.stateDir).champion!.metrics.dec_tps, 46);
  assert.equal(w.ledger.query({ kind: "task" }).at(-1)!.label, "reanchor");
});

test("resume refuses when the champion changed while paused, unless forced; and restarts the runner for queued trials", async () => {
  const w = world();
  updateState(w.cfg.stateDir, (s) => {
    s.champion = { label: "t6", hash: "h", metrics: {}, ts: "x" } as any;
  });
  await pauseRun(w.cfg, w.deps);
  updateState(w.cfg.stateDir, (s) => {
    s.champion!.label = "t9";
  });
  const no = await resumeRun(w.cfg, w.deps, { skipChecks: true });
  assert.equal(no.resumed, false);
  assert.match(no.text, /Not resumed: the champion changed while paused \(t6 -> t9\)/);
  enqueue(w.cfg.stateDir, { frozen: { trial: "t10", hash: "h", commit: "c", env: {}, submittedAt: "x" }, input: { lever: "x" } });
  const yes = await resumeRun(w.cfg, w.deps, { skipChecks: true, force: true });
  assert.equal(yes.resumed, true);
  assert.equal(yes.relaunch, true, "no session running: the CLI starts pi again");
  assert.deepEqual(w.started, ["runner"]);
});

test("a session without a heartbeat (older harness code) is found by a pi process in the workspace", async () => {
  const { sessionAlive } = await import("../lib/pause.ts");
  const { spawn } = await import("node:child_process");
  const ws = tmp("ws-");
  // A process that names itself pi (what /proc/<pid>/comm shows), running in the workspace.
  const p = spawn("python3", ["-c", "import ctypes, time; ctypes.CDLL(None).prctl(15, b'pi', 0, 0, 0); time.sleep(5)"], { cwd: ws });
  try {
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(sessionAlive(path.join(ws, ".loom-distro"), Date.now(), ws), true);
    assert.equal(sessionAlive(path.join(ws, ".loom-distro"), Date.now(), tmp()), false, "a pi elsewhere is not this session");
  } finally {
    p.kill();
  }
});

test("pause --now escalates an already-paused run: stops finish/automain/numgate/runner jobs, requeues trials, clears activity", async () => {
  const w = world();
  const item = (n: number) => ({ frozen: { trial: `t${n}`, hash: `h${n}`, commit: "c", env: {}, submittedAt: "x" }, input: { lever: `l${n}` } });
  enqueue(w.cfg.stateDir, item(11));
  enqueue(w.cfg.stateDir, item(12));
  takeNext(w.cfg.stateDir);
  updateState(w.cfg.stateDir, (s) => {
    s.measuring = { trial: "t11", stage: "perf", since: new Date().toISOString() };
    s.boxes = { rig2: { trial: "t11", stage: "gate", since: new Date().toISOString() } };
  });
  // Start active jobs representing runner, finish, automain, and strict numeric gate.
  w.store.start({ name: "loom-trial", cmd: "sleep 300", cwd: w.ws });
  w.store.start({ name: "loom-finish", cmd: "sleep 300", cwd: w.ws });
  w.store.start({ name: "automain", cmd: "sleep 300", cwd: w.ws });
  w.store.start({ name: "numgate-t11", cmd: "sleep 300", cwd: w.ws });
  // Step 1: graceful pause leaves running work in flight.
  const p1 = await pauseRun(w.cfg, w.deps, { reason: "evening pause" });
  assert.match(p1, /^paused/);
  assert.equal(running(w.cfg.stateDir).length, 1);
  assert.equal(w.store.status("loom-finish")?.state, "running");
  assert.equal(w.store.status("automain")?.state, "running");
  // Plain pause again without --now still reports Already paused without killing anything.
  const pAgain = await pauseRun(w.cfg, w.deps);
  assert.match(pAgain, /^Already paused/);
  assert.equal(w.store.status("loom-finish")?.state, "running");
  // Step 2: escalate with --now -> stops all running jobs, requeues t11 at head, clears state, marks now=true.
  const pNow = await pauseRun(w.cfg, w.deps, { now: true });
  assert.match(pNow, /^Already paused .* escalated with --now/);
  assert.match(pNow, /requeued t11/);
  assert.match(pNow, /loom-finish/);
  assert.match(pNow, /automain/);
  assert.match(pNow, /numgate-t11/);
  assert.deepEqual(running(w.cfg.stateDir), []);
  assert.deepEqual(queued(w.cfg.stateDir).map((i) => i.frozen.trial), ["t11", "t12"]);
  assert.equal(readState(w.cfg.stateDir).measuring, undefined);
  assert.equal(readState(w.cfg.stateDir).boxes, undefined);
  assert.notEqual(w.store.status("loom-trial")?.state, "running");
  assert.notEqual(w.store.status("loom-finish")?.state, "running");
  assert.notEqual(w.store.status("automain")?.state, "running");
  assert.notEqual(w.store.status("numgate-t11")?.state, "running");
  assert.equal(readPause(w.cfg.stateDir)?.now, true);
  // Step 3: calling --now again when nothing is left reports cleanly.
  const pIdle = await pauseRun(w.cfg, w.deps, { now: true });
  assert.match(pIdle, /no active trials or jobs running/);
});

test("first-time pause --now also stops non-runner workspace jobs (autorelease-finish, loom-finish)", async () => {
  const w = world();
  w.store.start({ name: "autorelease-finish", cmd: "sleep 300", cwd: w.ws });
  w.store.start({ name: "loom-finish", cmd: "sleep 300", cwd: w.ws });
  const out = await pauseRun(w.cfg, w.deps, { now: true });
  assert.match(out, /stopped jobs:.*autorelease-finish/);
  assert.match(out, /loom-finish/);
  assert.notEqual(w.store.status("autorelease-finish")?.state, "running");
  assert.notEqual(w.store.status("loom-finish")?.state, "running");
});

test("enabled:false boxes are never spawned (even with stale in-memory cfg) and trial-run/box-exec refuse without invoking ssh", async () => {
  const { spawnSync } = await import("node:child_process");
  const { findBox } = await import("../lib/box.ts");
  const { runnerJobs, runnersToStart, startRunners } = await import("../lib/pause.ts");
  const ws = tmp("box-disabled-");
  const sshTrip = path.join(ws, "ssh-was-called");
  const fakeSsh = path.join(ws, "fake-ssh");
  fs.writeFileSync(fakeSsh, `#!/bin/sh\ntouch ${JSON.stringify(sshTrip)}\nexit 99\n`, { mode: 0o755 });

  // Initially rig2 is enabled in memory (simulating a long-lived session's stale cfg before reload).
  const initialRaw = {
    boxes: [
      { name: "rig2", host: "user@192.0.2.10", sshBin: fakeSsh, enabled: true },
      { name: "rig3", host: "user@192.0.2.11", sshBin: fakeSsh, enabled: true },
    ],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(initialRaw));
  const staleCfg = resolveConfig(initialRaw, { cwd: ws });
  const store = new JobStore(path.join(staleCfg.stateDir, "jobs"));

  // Supervisor flips rig2 to enabled:false on disk while session still holds staleCfg!
  const updatedRaw = {
    boxes: [
      { name: "rig2", host: "user@192.0.2.10", sshBin: fakeSsh, enabled: false },
      { name: "rig3", host: "user@192.0.2.11", sshBin: fakeSsh, enabled: true },
    ],
  };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(updatedRaw));
  const freshCfg = resolveConfig(updatedRaw, { cwd: ws });

  // 1. findBox refuses disabled box (allowDisabled:true still allows metadata lookup if explicitly requested).
  assert.throws(() => findBox(freshCfg, "rig2"), /rig2 is disabled/);
  assert.equal(findBox(freshCfg, "rig2", { allowDisabled: true }).name, "rig2");
  assert.equal(findBox(freshCfg, "rig3").name, "rig3");

  // 2. runnerJobs / runnersToStart / startRunners skip rig2 EVEN when called with staleCfg!
  assert.deepEqual(runnerJobs(staleCfg).map((j) => j.name), ["loom-trials", "loom-trials-rig3"]);
  assert.deepEqual(runnersToStart(staleCfg, store, [{}]).map((j) => j.name), ["loom-trials", "loom-trials-rig3"]);

  // 3. Direct trial-run.mjs --box rig2 exits 0 without touching fakeSsh.
  const tr = spawnSync("node", ["--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, "..", "scripts", "trial-run.mjs"), ws, "--box", "rig2"], { encoding: "utf-8" });
  assert.equal(tr.status, 0, tr.stdout + tr.stderr);
  assert.match(tr.stdout, /box rig2 is disabled/);
  assert.equal(fs.existsSync(sshTrip), false, "trial-run.mjs must NEVER call ssh for a disabled box");

  // 4. Direct box-exec.mjs rig2 fails loudly without touching fakeSsh.
  const bx = spawnSync("node", ["--disable-warning=ExperimentalWarning", path.join(import.meta.dirname, "..", "scripts", "box-exec.mjs"), ws, "rig2", "echo hi"], { encoding: "utf-8" });
  assert.notEqual(bx.status, 0);
  assert.match(bx.stderr, /box rig2 is disabled/);
  assert.equal(fs.existsSync(sshTrip), false, "box-exec.mjs must NEVER call ssh for a disabled box");

  // Keep startRunners clean check: only local + rig3, never rig2.
  const startedNames: string[] = [];
  const mockStore = { status: () => undefined, start: (o: { name: string }) => { startedNames.push(o.name); } } as any;
  startRunners(staleCfg, mockStore);
  assert.deepEqual(startedNames, ["loom-trials", "loom-trials-rig3"]);
});
