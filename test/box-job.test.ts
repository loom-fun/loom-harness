// Box jobs (job_start box: NAME; scripts/box-job.mjs; redesign F4.1): off by default; run on the box through box-exec
// while holding the box, wait for the box's trial runner, and end like any job so the agent is woken. A fake ssh runs
// the "remote" command on this machine in the mapped directory; no GPU.
//
//   node --test test/box-job.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import jobs from "../extensions/jobs.ts";
import { boxHeld } from "../lib/box.ts";
import { resolveConfig } from "../lib/config.ts";
import { JobStore } from "../lib/jobs.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const SSH = new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname;
const SCRIPT = new URL("../scripts/box-job.mjs", import.meta.url).pathname;

function workspace(jobsCfg?: Record<string, unknown>) {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const raw = { workspace: ws, ...(jobsCfg ? { jobs: jobsCfg } : {}), boxes: [{ name: "b1", host: "u@box", sshBin: SSH, pathMap: { [ws]: remote } }] };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  return { ws, remote, cfg: resolveConfig(raw, { cwd: ws }) };
}

function host() {
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {} };
  jobs(pi);
  return { tools, fire: async (e: string, ctx: any) => { for (const f of handlers[e] ?? []) await f({}, ctx); } };
}

const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok(), what);
};

test("job_start with a box: refused while jobs.box is off; with it on, the job runs on the box and ends like any job", async () => {
  const off = workspace();
  const h1 = host();
  await h1.fire("session_start", { cwd: off.ws });
  const r = await h1.tools.job_start.execute("1", { name: "far", cmd: "echo hi", box: "b1" }, undefined, undefined, { cwd: off.ws });
  assert.match(r.content[0].text, /box jobs are off/);
  assert.equal(new JobStore(path.join(off.cfg.stateDir, "jobs")).list().length, 0);

  const on = workspace({ box: true });
  const h2 = host();
  await h2.fire("session_start", { cwd: on.ws });
  assert.match((await h2.tools.job_start.execute("2", { name: "far", cmd: "echo hi", box: "nope" }, undefined, undefined, { cwd: on.ws })).content[0].text, /no enabled box named nope/);
  // The command names a workspace path: box-exec maps it to the box's, so it runs in the box's copy.
  const started = await h2.tools.job_start.execute("3", { name: "far", cmd: `pwd > ${on.ws}/where; exit 3`, box: "b1" }, undefined, undefined, { cwd: on.ws });
  assert.match(started.content[0].text, /started far \(pid \d+\) on box b1/);
  const store = new JobStore(path.join(on.cfg.stateDir, "jobs"));
  await until(() => store.status("far")?.state !== "running", "the job ends");
  assert.equal(store.status("far")?.exitCode, 3, "the remote command's exit code is the job's");
  assert.ok(fs.existsSync(path.join(on.remote, "where")), "it ran with the box's paths");
  assert.match(store.tail("far"), /holding box b1; running there[\s\S]*box b1: exit 3; hold released/);
  assert.equal(boxHeld(on.cfg.stateDir, "b1"), undefined, "the hold is released");
  assert.equal(store.takeFinished().map((s) => s.name).join(), "far", "it is announced like any finished job");
});

test("a box job waits while the box's runner has a trial there, holds the box while it runs, then releases it", async () => {
  const w = workspace({ box: true });
  updateState(w.cfg.stateDir, (s) => {
    s.boxes = { b1: { trial: "t9", since: new Date().toISOString() } };
  });
  const started = path.join(w.remote, "started");
  const go = path.join(w.remote, "go");
  const cmd = `touch ${w.ws}/started; while [ ! -f ${w.ws}/go ]; do sleep 0.05; done`;
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", SCRIPT, w.ws, "b1", cmd], { env: { ...process.env, LOOM_DISTRO_TEST: "1", BOX_JOB_POLL_MS: "30" }, stdio: "ignore" });
  const exited = new Promise<number | null>((r) => child.on("exit", r));
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!fs.existsSync(started), "nothing runs while the box's runner has a trial there");
  updateState(w.cfg.stateDir, (s) => {
    delete s.boxes;
  });
  await until(() => fs.existsSync(started), "it starts once the trial is done");
  assert.equal(boxHeld(w.cfg.stateDir, "b1")?.pid, child.pid, "the box is held by the job meanwhile");
  fs.writeFileSync(go, "");
  assert.equal(await exited, 0);
  assert.equal(boxHeld(w.cfg.stateDir, "b1"), undefined);
});
