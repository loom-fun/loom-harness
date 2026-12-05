// The GPU lock's users (redesign F8 part 2): with gpuLocks.enabled the trial runner, job_start gpu and box jobs take
// it; a box hold counts as a quality holder for every lock user. Off by default: nothing changes. No GPU.
//
//   node --test test/gpulock-users.test.ts

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import jobs from "../extensions/jobs.ts";
import { holdBox, releaseBox } from "../lib/box.ts";
import { HARNESS_ROOT, resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { gpuRunCommand, gpuStatus, tryAcquire } from "../lib/gpulock.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { readState } from "../lib/state.ts";
import { submitTrial } from "../lib/submit.ts";
import { tmp } from "./helpers.ts";

const logOf = (sd: string) => (fs.existsSync(path.join(sd, "gpu-locks.log")) ? fs.readFileSync(path.join(sd, "gpu-locks.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l)) : []);
const until = async (ok: () => boolean, what: string) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 25));
  assert.ok(ok(), what);
};
const sleeper = (s: number) => spawn("sleep", [String(s)], { stdio: "ignore" });

test("a box hold is a quality holder of that GPU for every lock user, released only the old way", () => {
  const sd = tmp("gl-");
  const s = sleeper(30);
  try {
    holdBox(sd, "rig2", "P0.1 exact-sequence rerun", s.pid!);
    const r = tryAcquire(sd, "rig2", { who: "devtest", purpose: "card", priority: "quality", timing: false });
    assert.ok(!r.ok && /held by box hold \(quality, timing: P0\.1 exact-sequence rerun\)/.test(r.why), JSON.stringify(r));
    assert.equal(gpuStatus(sd, "local").holders.length, 0, "only that box");
    releaseBox(sd, "rig2");
    assert.ok(tryAcquire(sd, "rig2", { who: "devtest", purpose: "card", priority: "quality", timing: false }, { id: r.id }).ok);
  } finally {
    s.kill();
  }
});

test("job_start gpu with gpuLocks.enabled runs the command holding the local lock; off, the command is unchanged", async () => {
  for (const enabled of [true, false]) {
    const ws = tmp("ws-");
    const raw = { workspace: ws, gpuLocks: { enabled } };
    fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
    const cfg = resolveConfig(raw, { cwd: ws });
    const handlers: Record<string, Function[]> = {};
    const tools: Record<string, any> = {};
    jobs({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {} } as any);
    for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
    const holders = path.join(cfg.stateDir, "gpu", "local", "holders");
    const out = path.join(ws, "held");
    const r = await tools.job_start.execute("1", { name: "bench", cmd: `ls ${holders} 2>/dev/null | wc -l > ${out}; exit 4`, gpu: true }, undefined, undefined, { cwd: ws });
    assert.equal(/waits for the local GPU lock/.test(r.content[0].text), enabled);
    const store = new JobStore(path.join(cfg.stateDir, "jobs"));
    await until(() => store.status("bench")?.state !== "running", "the job ends");
    assert.equal(store.status("bench")?.exitCode, 4, "the command's exit code is the job's");
    assert.equal(fs.readFileSync(out, "utf-8").trim(), enabled ? "1" : "0");
    assert.deepEqual(logOf(cfg.stateDir).map((l) => [l.event, l.who, l.purpose]), enabled ? [["acquire", "worker job", "job bench"], ["release", "worker job", "job bench"]] : []);
    for (const f of handlers.session_shutdown ?? []) await f({}, { cwd: ws });
  }
});

test("gpuRunCommand quotes its parts: a command with quotes and a purpose with spaces run as given", () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const cmd = gpuRunCommand(HARNESS_ROOT, "local", { purpose: "it's a test", who: "me" }, `echo "a 'b'"; exit 5`);
  const r = spawnSync("sh", ["-c", cmd], { cwd: ws, encoding: "utf-8" });
  assert.equal(r.status, 5, r.stderr);
  assert.equal(r.stdout.trim(), "a 'b'");
  assert.equal(logOf(path.join(ws, ".loom-distro"))[0].purpose, "it's a test");
});

test("the trial runner with gpuLocks.enabled waits for the local GPU's holder, then holds it for the trial", async () => {
  const ws = tmp("async-");
  for (const a of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) await defaultRunner("git", a, { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const raw = { workspace: ".", gpuLocks: { enabled: true }, commands: { build: 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/seen.py && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json', perf: "cat {pkg}/m.json" } };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const git = new Git(defaultRunner, ws, cfg.source);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), "loom-distro.json\n");
  const quiet = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  await submitTrial({ cfg, ledger: new Ledger(cfg.ledgerPath), git, probe: quiet, startRunner: () => {} }, { lever: "baseline" });
  // Someone else's GPU work holds the local GPU for about 1.5 s (its process ends: the lock is cleared). A grandchild,
  // so init reaps it: a direct child would stay a zombie (alive to kill 0) while spawnSync blocks the event loop.
  const other = Number(spawnSync("sh", ["-c", "sleep 1.5 >/dev/null 2>&1 & echo $!"], { encoding: "utf-8" }).stdout.trim());
  assert.ok(tryAcquire(cfg.stateDir, "local", { who: "fable", purpose: "q36 diag", priority: "other", timing: true, pid: other }).ok);
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HARNESS_ROOT, "scripts", "trial-run.mjs"), ws], { encoding: "utf-8", timeout: 60_000, env: { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /waiting for GPU local: held by fable \(other, timing: q36 diag\)[\s\S]*running t1 baseline[\s\S]*t1: baseline/);
  assert.deepEqual(logOf(cfg.stateDir).map((l) => [l.event, l.who]), [["acquire", "fable"], ["clear", "fable"], ["acquire", "runner"], ["release", "runner"]]);
  assert.equal(readState(cfg.stateDir).champion?.label, "t1");
  assert.deepEqual(gpuStatus(cfg.stateDir, "local"), { holders: [], waiters: [] });
});

test("a box job with gpuLocks.enabled takes the box's lock before holding the box, and releases both", () => {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const raw = { workspace: ws, gpuLocks: { enabled: true }, boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  // box-exec maps workspace paths to the box's: look at the lock through a path outside the workspace.
  const holders = path.join(tmp("look-"), "holders");
  fs.mkdirSync(path.join(cfg.stateDir, "gpu", "b1", "holders"), { recursive: true });
  fs.symlinkSync(path.join(cfg.stateDir, "gpu", "b1", "holders"), holders);
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HARNESS_ROOT, "scripts", "box-job.mjs"), ws, "b1", `ls ${holders}/ | wc -l; exit 2`], { encoding: "utf-8", env: { ...process.env, LOOM_DISTRO_TEST: "1", BOX_JOB_POLL_MS: "30" }, timeout: 30_000 });
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stdout, /^1$/m, "its lock was held while the command ran");
  assert.deepEqual(logOf(cfg.stateDir).map((l) => [l.event, l.who]), [["acquire", "box job"], ["release", "box job"]]);
  assert.deepEqual(gpuStatus(cfg.stateDir, "b1"), { holders: [], waiters: [] }, "lock and hold released");
});

test("an A/A calibration with gpuLocks.enabled holds its GPU's lock (priority quality) while it measures", async () => {
  const ws = tmp("async-");
  for (const a of [["init", "-q"], ["config", "user.email", "t@t"], ["config", "user.name", "t"]]) await defaultRunner("git", a, { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const raw = { workspace: ".", gpuLocks: { enabled: true }, commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json # {src}', perf: "cat {pkg}/m.json" } };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  await new Git(defaultRunner, ws, cfg.source).commitAll("init");
  fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), ".loom-distro\nloom-distro.json\n");
  const env = { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" };
  const tryMjs = path.join(HARNESS_ROOT, "scripts", "try.mjs");
  assert.equal(spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", tryMjs, ws, "--lever", "baseline"], { encoding: "utf-8", env, timeout: 60_000 }).status, 0);
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", tryMjs, ws, "--calibrate", "--pairs", "3"], { encoding: "utf-8", env, timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const cal = logOf(cfg.stateDir).filter((l) => l.who === "calibration");
  assert.deepEqual(cal.map((l) => [l.event, l.priority, l.purpose]), [["acquire", "quality", "A/A on local"], ["release", "quality", "A/A on local"]]);
  assert.deepEqual(gpuStatus(cfg.stateDir, "local"), { holders: [], waiters: [] });
});
