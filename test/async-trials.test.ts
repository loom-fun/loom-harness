// Asynchronous trials: the queue, submission rules, the quiet window, and the background runner end to end
// (real processes, fake build and perf commands, no GPU).
//
//   node --test test/async-trials.test.ts

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe, Proc } from "../lib/gpu.ts";
import { checkQuiet, isLight } from "../lib/guard.ts";
import { Ledger } from "../lib/ledger.ts";
import { enqueue, finish, inFlight, queued, recoverStale, running, takeNext, takeResults } from "../lib/queue.ts";
import { readState, updateState } from "../lib/state.ts";
import { asyncMode, submitTrial, typicalTrialMinutes } from "../lib/submit.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const quiet: Probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };

const BUILD = 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/seen.py && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json';

async function workspace(extra: Record<string, unknown> = {}) {
  const ws = tmp("async-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const raw = { workspace: ".", commands: { build: BUILD, perf: "cat {pkg}/m.json" }, ...extra };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  const git = new Git(defaultRunner, ws, cfg.source);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), "loom-distro.json\n");
  return { ws, cfg, git, ledger: new Ledger(cfg.ledgerPath) };
}

/* ---- mode ---- */

test("async is the default for a remote agent with a {src} build, and off for a local agent or a live-tree build", () => {
  const base = { commands: { build: "b {src}" } };
  assert.equal(asyncMode(resolveConfig(base, { cwd: "/" })).async, true);
  assert.match(asyncMode(resolveConfig({ ...base, agent: { location: "local" } }, { cwd: "/" })).why, /local agent waits/);
  assert.match(asyncMode(resolveConfig({ commands: { build: "b" } }, { cwd: "/" })).why, /no \{src\}/);
  assert.equal(asyncMode(resolveConfig({ ...base, trial: { async: "never" } }, { cwd: "/" })).async, false);
  assert.equal(asyncMode(resolveConfig({ ...base, agent: { location: "local" }, trial: { async: "always" } }, { cwd: "/" })).async, true);
});

/* ---- queue ---- */

const item = (n: number, lever = `l${n}`) => ({ frozen: { trial: `t${n}`, hash: `h${n}`, commit: "c", env: {}, submittedAt: "x" }, input: { lever } });

test("the queue runs oldest first, numerically (t10 after t9), and each result is delivered once", () => {
  const dir = tmp("q-");
  for (const n of [10, 9, 11]) enqueue(dir, item(n));
  assert.deepEqual(queued(dir).map((i) => i.frozen.trial), ["t9", "t10", "t11"]);
  const a = takeNext(dir)!;
  assert.equal(a.frozen.trial, "t9");
  assert.deepEqual(inFlight(dir).map((i) => i.frozen.trial), ["t9", "t10", "t11"], "running first, then queued");
  finish(dir, "t9", { trial: "t9", status: "kept", summary: "ok" });
  assert.deepEqual(running(dir), []);
  assert.deepEqual(takeResults(dir).map((r) => r.trial), ["t9"]);
  assert.deepEqual(takeResults(dir), []);
});

test("a trial left running by a dead runner is reported as could not measure (submit it again as is), not left waiting forever", () => {
  const dir = tmp("q-");
  enqueue(dir, item(3));
  takeNext(dir);
  assert.deepEqual(recoverStale(dir), ["t3"]);
  const [r] = takeResults(dir);
  assert.equal(r.report.status, "unmeasured");
  assert.match(r.report.summary, /could not measure: the trial runner stopped before it finished; nothing was kept/);
});

/* ---- submission ---- */

test("submit freezes, queues and starts the runner; the reply says what to do meanwhile", async () => {
  const w = await workspace();
  let started = 0;
  const r = await submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => started++ }, { lever: "tile 128" });
  assert.equal(r.kind, "queued");
  assert.equal(r.trial, "t1");
  assert.equal(started, 1);
  assert.match(r.text, /t1 tile 128: started with the source as it is now/);
  assert.match(r.text, /prepare the next change/);
  assert.match(r.text, /CPU-heavy commands are held while a measurement is in progress/);
  assert.equal(queued(w.cfg.stateDir)[0].frozen.commit.length, 40);
});

test("the same source and env as a queued trial is a repeat; a third in-flight trial is refused", async () => {
  const w = await workspace();
  const d = { cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} };
  await submitTrial(d, { lever: "a" });
  assert.match((await submitTrial(d, { lever: "a again" })).text, /already queued as t1/);
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 1\n");
  const second = await submitTrial(d, { lever: "b" });
  assert.match(second.text, /queued behind t1/);
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 2\n");
  const third = await submitTrial(d, { lever: "c" });
  assert.equal(third.kind, "full");
  assert.match(third.text, /2 trials are already in flight \(t1 a; t2 b\)/);
});

test("while someone else's run is on the GPU a submission queues and waits its turn, and the reply names who holds it", async () => {
  const w = await workspace();
  const foreign: Proc = { pid: 999, ppid: 1, etimes: 3600, comm: "loom-serve", args: "" };
  let started = 0;
  const r = await submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: { ...quiet, procs: async () => [foreign] }, startRunner: () => void started++ }, { lever: "x" });
  assert.equal(r.kind, "queued");
  assert.match(r.text, /It will wait for the GPU \(now: loom-serve \(pid 999, running 60 min\) is using the GPU and is not ours/);
  assert.equal(queued(w.cfg.stateDir).length, 1);
  assert.equal(started, 1, "the runner starts; it waits for the GPU before measuring");
});

test("the expected wait comes from recent trials' stage times", () => {
  const l = new Ledger(path.join(tmp(), "l.jsonl"));
  for (const s of [300, 420, 360]) l.append({ kind: "variant", label: "t", stages: [{ name: "build", ok: true, seconds: 60 }, { name: "perf", ok: true, seconds: s }] });
  assert.equal(typicalTrialMinutes(l), 7);
});

/* ---- quiet window ---- */

test("light commands pass during a measurement; builds, compiles and scripts are held", () => {
  for (const c of ["cat kit/gen.py", "grep -n flash2 kit/*.py | head", "git diff --stat", "sed -n 10,40p a.py", "ls -la && wc -l kit/*.py", "rg -n WMMA kit"]) assert.ok(isLight(c), c);
  for (const c of ["python3 kit/build.py cfg.json pkg", "loom-compile x.loom", "make -j", "git gc", "bash -c 'cat x'", "node bench.mjs"]) assert.ok(!isLight(c), c);
  const m = { trial: "t7", stage: "perf", since: new Date(Date.now() - 4 * 60000).toISOString() };
  assert.match(checkQuiet("python3 kit/build.py", m)!.reason, /t7 is in a timed stage \(perf, 4 min so far\).*held/);
  assert.equal(checkQuiet("cat x", m), undefined);
  assert.equal(checkQuiet("python3 x.py", undefined), undefined, "nothing measuring: anything goes");
  assert.equal(checkQuiet("python3 x.py", { ...m, since: new Date(Date.now() - 5 * 3600_000).toISOString() }), undefined, "a stale marker does not block forever");
});

/* ---- the runner, end to end ---- */

function runRunner(ws: string) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/trial-run.mjs`, ws], { encoding: "utf-8", timeout: 120_000, env: { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" } });
}

test("the runner drains the queue in order, keeps a win, and the agent's later edits never reach a queued build", async () => {
  const w = await workspace();
  const d = { cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} };
  // t1: the baseline; t2: a win with TPS=56. Between and after submissions the agent keeps editing.
  await submitTrial(d, { lever: "baseline", env: { TPS: "50" } });
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 1\n");
  await submitTrial(d, { lever: "win", env: { TPS: "56" } });
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 2\n");
  const r = runRunner(w.ws);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /running t1 baseline[\s\S]*t1: baseline[\s\S]*running t2 win[\s\S]*t2: kept/);
  const results = takeResults(w.cfg.stateDir);
  assert.deepEqual(results.map((x) => [x.trial, x.report.status]), [["t1", "baseline"], ["t2", "kept"]]);
  const st = readState(w.cfg.stateDir);
  assert.equal(st.champion!.label, "t2");
  assert.equal(fs.readFileSync(path.join(st.champion!.pkg!, "seen.py"), "utf-8"), "v = 1\n", "t2 was built from the source frozen at its submission");
  assert.equal((await defaultRunner("git", ["show", "HEAD:kernel.py"], { cwd: w.ws })).stdout, "v = 1\n");
  assert.equal(fs.readFileSync(path.join(w.ws, "kernel.py"), "utf-8"), "v = 2\n", "the working tree keeps the newest edit");
  assert.equal(st.measuring, undefined);
  assert.deepEqual(inFlight(w.cfg.stateDir), []);
});

test("a trial the harness cannot run is reported as failed, and the runner continues with the next", async () => {
  const w = await workspace({ commands: { build: "exit 3 # {src}", perf: "cat {pkg}/m.json" } });
  const d = { cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} };
  await submitTrial(d, { lever: "broken" });
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 1\n");
  await submitTrial(d, { lever: "also broken" });
  const r = runRunner(w.ws);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(takeResults(w.cfg.stateDir).map((x) => x.report.status), ["failed", "failed"]);
});

test("try.mjs runs one trial from the command line and exits 0 for a baseline", async () => {
  const w = await workspace();
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/try.mjs`, w.ws, "--lever", "baseline", "--env", "TPS=50"], {
    encoding: "utf-8",
    timeout: 120_000,
    env: { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" },
  });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)!), { status: "baseline", trial: "t1" });
});

test("try.mjs --calibrate measures the champion against itself and stores the calibration for this machine", async () => {
  const w = await workspace();
  const env = { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" };
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/try.mjs`, w.ws, "--lever", "baseline"], { encoding: "utf-8", env, timeout: 60_000 });
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/try.mjs`, w.ws, "--calibrate", "--pairs", "3"], { encoding: "utf-8", env, timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /A\/A calibration on .*3 pairs/);
  assert.match(r.stdout, /dec_tps: resolvable ±0\.00% at 3 pairs/);
  const cal = JSON.parse(fs.readFileSync(path.join(w.cfg.stateDir, "calibration.json"), "utf-8"));
  assert.equal(Object.keys(cal).length, 1);
});

test("a local A/A with boxes enabled waits for the CPU lock before its runs (a box runner's local build must not overlap it)", async () => {
  const w = await workspace();
  const env = { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" };
  spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/try.mjs`, w.ws, "--lever", "baseline"], { encoding: "utf-8", env, timeout: 60_000 });
  // Boxes enabled only now (the baseline above is local either way); a live process holds the CPU lock for ~3 s.
  const cfgFile = path.join(w.ws, "loom-distro.json");
  fs.writeFileSync(cfgFile, JSON.stringify({ ...JSON.parse(fs.readFileSync(cfgFile, "utf-8")), boxes: [{ name: "b1", host: "u@h", enabled: true }] }));
  // Not our child (a child would stay a zombie, alive to kill(0), while spawnSync blocks the reaper): an orphan.
  const pid = Number(execFileSync("sh", ["-c", "sleep 3 >/dev/null 2>&1 & echo $!"], { encoding: "utf-8" }).trim());
  fs.writeFileSync(path.join(w.cfg.stateDir, "cpu.lock"), JSON.stringify({ pid, who: "box build", since: "x" }));
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/try.mjs`, w.ws, "--calibrate", "--pairs", "3"], { encoding: "utf-8", env, timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.ok(Date.now() - t0 >= 2500, `the A/A waited for the lock (took ${Date.now() - t0} ms)`);
});

/* ---- stale candidates and stacking (the agent keeps working while trials run) ---- */

async function asyncWorld() {
  const w = await workspace({ trial: { async: "always", maxInFlight: 3 } });
  fs.writeFileSync(path.join(w.ws, "other.py"), "o = 0\n");
  await w.git.commitAll("other");
  const { loomTry, runFrozen } = await import("../lib/trial.ts");
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  const submit = (lever: string, env: Record<string, string>) => submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} }, { lever, env });
  const runNext = async () => {
    const it = takeNext(w.cfg.stateDir)!;
    const r = await runFrozen(deps, it.input, it.frozen);
    finish(w.cfg.stateDir, it.frozen.trial, r);
    return r;
  };
  const write = (f: string, v: string) => fs.writeFileSync(path.join(w.ws, f), v);
  return { ...w, submit, runNext, write };
}

test("a candidate frozen while an earlier one was in flight is measured fairly when it carries the kept change", async () => {
  const w = await asyncWorld();
  w.write("kernel.py", "v = 1\n");
  assert.equal((await w.submit("A in kernel.py", { TPS: "55" })).kind, "queued");
  w.write("other.py", "o = 1\n"); // keeps working on another file, with A still in the tree
  assert.equal((await w.submit("B in other.py", { TPS: "60" })).kind, "queued");
  assert.equal((await w.runNext()).status, "kept");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
});

const fileAt = (w: Awaited<ReturnType<typeof asyncWorld>>, ref: string, f: string) => execFileSync("git", ["show", `${ref}:${f}`], { cwd: w.ws, encoding: "utf-8" });

test("a candidate that lacks a change kept while it waited is rebased onto the champion and measured as itself", async () => {
  const w = await asyncWorld();
  w.write("kernel.py", "v = 1\n");
  await w.submit("A in kernel.py", { TPS: "55" });
  w.write("kernel.py", "v = 0\n"); // backs A out of the tree, then works elsewhere
  w.write("other.py", "o = 1\n");
  assert.equal((await w.submit("B in other.py", { TPS: "60" })).kind, "queued", "the champion's version of A's file is fine");
  assert.equal((await w.runNext()).status, "kept");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.match(b.summary, /rebased onto t2: took t2's version of kernel\.py \(kept while it waited\)/);
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "kernel.py"), "v = 1\n", "measured with A's kept change");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "other.py"), "o = 1\n", "and its own");
});

test("a candidate that still carries a rejected in-flight change has it removed and is measured as its own change (t15)", async () => {
  const w = await asyncWorld();
  w.write("kernel.py", "v = 1\n");
  await w.submit("A in kernel.py", { TPS: "45" });
  w.write("other.py", "o = 1\n");
  await w.submit("B in other.py", { TPS: "60" });
  assert.equal((await w.runNext()).status, "rejected");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.match(b.summary, /rebased onto t1: dropped t2's change to kernel\.py \(t2 was not kept\)/);
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "kernel.py"), "v = 0\n", "without the rejected change");
});

test("two candidates in flight on the same file are refused at submit", async () => {
  const w = await asyncWorld();
  w.write("kernel.py", "v = 1\n");
  await w.submit("A", { TPS: "55" });
  w.write("kernel.py", "v = 2\n");
  const r = await w.submit("A again", { TPS: "56" });
  assert.equal(r.kind, "refused");
  assert.match(r.text, /t2 \(A\) is in flight and changes kernel\.py, which you changed again since/);
  w.write("kernel.py", "v = 1\n");
  w.write("other.py", "o = 1\n");
  assert.equal((await w.submit("B elsewhere", { TPS: "60" })).kind, "queued", "other files are fine");
});

test("a busy GPU does not refuse a submission: the trial queues, and the reply says what it waits for", async () => {
  const w = await asyncWorld();
  w.write("kernel.py", "v = 1\n");
  const busy = { ...quiet, busy: () => [80] };
  const r = await submitTrial({ cfg: w.cfg, ledger: w.ledger, git: w.git, probe: busy, startRunner: () => {} }, { lever: "A", env: { TPS: "55" } });
  assert.equal(r.kind, "queued");
  assert.match(r.text, /It will wait for the GPU \(now: GPU is 80% busy/);
});

test("during a timed stage, work on another machine is not held; local GPU and CPU work is", () => {
  const m = { trial: "t13", stage: "guards", since: new Date(Date.now() - 20 * 60_000).toISOString() };
  // rules.remoteCommands: ssh, scp, sftp and the configured boxes' wrappers (here a box named rig2).
  const remote = ["ssh", "scp", "sftp", "rig2"];
  assert.equal(checkQuiet("~/Projects/loom/tools/rig2 run python3 prof/diag.py", m, Date.now(), remote), undefined, "the lab wrapper");
  assert.equal(checkQuiet("ssh -J me@jump user@box 'cd x && python3 bench.py' && cat out.txt", m), undefined, "ssh");
  assert.equal(checkQuiet("git checkout -- kit/gen_moe.py && ~/Projects/loom/tools/rig2 put prof/x.py work/x.py", m, Date.now(), remote), undefined);
  assert.match(checkQuiet("~/loom/.tools/bin/python scripts/loom/perf_decode.py prof/pkg_q17 --part decode", m)!.reason, /held/, "a local benchmark");
  assert.match(checkQuiet("ssh box true && python3 kit/build.py", m)!.reason, /held/, "a local build after a remote step");
  assert.match(checkQuiet("rig2 run x", m, Date.now(), [])!.reason, /held/, "only the configured remote programs");
});

test("a trial ending during a calibration leaves the calibration's marker: the agent's GPU work stays held", async () => {
  const w = await workspace();
  const { loomTry } = await import("../lib/trial.ts");
  const deps = { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  updateState(w.cfg.stateDir, (s) => {
    s.measuring = { trial: "calibration", stage: "A/A", since: new Date().toISOString() };
  });
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 7\n");
  await loomTry(deps, { lever: "x", env: { TPS: "51" } });
  assert.equal(readState(w.cfg.stateDir).measuring?.trial, "calibration");
});

test("runnerLingerMin: an idle runner waits for work, and leaves a queued trial to a runner idle longer (rig3 got none)", async () => {
  const { clearIdle, markIdle, shouldYield, whoTakes } = await import("../lib/runnerfair.ts");
  assert.equal(whoTakes([{ name: "local", pid: 1, idleSince: 20, seen: 0 }, { name: "rig3", pid: 2, idleSince: 10, seen: 0 }]), "rig3");
  const w = await workspace({ trial: { runnerLingerMin: 0.05 } });
  const d = { cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} };
  await submitTrial(d, { lever: "baseline", env: { TPS: "50" } });
  // Another runner has been idle longer and polled just now (fresh for FRESH_MS, longer than this linger): this one
  // yields, lingers 3 s and exits.
  markIdle(w.cfg.stateDir, "rig3", 1);
  assert.equal(shouldYield(w.cfg.stateDir, "local"), true);
  const t0 = Date.now();
  const r1 = runRunner(w.ws);
  assert.equal(r1.status, 0, r1.stderr);
  assert.ok(Date.now() - t0 >= 3000, "it lingered");
  assert.doesNotMatch(r1.stdout, /running t1/, "it left the trial to the runner idle longer");
  // That runner stopped polling (gone or waiting for its GPU): after FRESH_MS its marker no longer counts.
  clearIdle(w.cfg.stateDir, "rig3");
  markIdle(w.cfg.stateDir, "rig3", 1, Date.now() - 60_000);
  const r2 = runRunner(w.ws);
  assert.match(r2.stdout, /running t1/);
  assert.ok(!fs.existsSync(path.join(w.cfg.stateDir, "runners", "local.json")), "its marker is removed when it exits");
});

test("trial.focusBoxes and loom_try box: a long trial waits for a listed box, the local runner leaves it, and a box is validated", async () => {
  const { eligible, markIdle, placementError, shouldYield } = await import("../lib/runnerfair.ts");
  const boxes = [{ name: "rig2", host: "u@h2" }, { name: "rig3", host: "u@h3" }];
  const w = await workspace({ boxes, commands: { build: BUILD, perf: "cat {pkg}/m.json", perfFocus: { long: "cat {pkg}/m.json" } }, trial: { focusBoxes: { long: ["rig2", "rig3"] } } });
  const c = w.cfg;
  assert.equal(placementError(c, { focus: "long" }), undefined);
  assert.equal(placementError(c, { focus: "long", box: "rig3" }), undefined);
  assert.match(placementError(c, { box: "rig9" })!, /Unknown box rig9: use one of local, rig2, rig3/);
  assert.match(placementError(c, { focus: "long", box: "local" })!, /Focus long runs only on rig2, rig3/);
  assert.equal(eligible(c, { focus: "long" }, "local"), false);
  assert.equal(eligible(c, { focus: "long", box: "rig3" }, "rig2"), false, "a pin narrows the list");
  assert.equal(eligible(c, { focus: "decode" }, "local"), true, "an unlisted focus runs anywhere");
  // No deadlock: a halo runner does not yield to an idle-longer local runner that may not run the trial.
  markIdle(c.stateDir, "local", 1);
  markIdle(c.stateDir, "rig2", 2);
  assert.equal(shouldYield(c.stateDir, "rig2", Date.now(), undefined, (m) => eligible(c, { focus: "long" }, m)), false);
  assert.equal(shouldYield(c.stateDir, "rig2"), true, "an unplaced trial goes to the runner idle longest");
  const d = { cfg: c, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} };
  const bad = await submitTrial(d, { lever: "x", env: { TPS: "50" }, box: "rig9" });
  assert.equal(bad.kind, "refused");
  // The local runner leaves a long trial in the queue.
  await submitTrial(d, { lever: "baseline", env: { TPS: "50" }, focus: "long" });
  const r = runRunner(w.ws);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /running t1/);
  assert.deepEqual(queued(c.stateDir).map((i) => i.frozen.trial), ["t1"]);
});

test("trial.spread end to end: the owner runner posts its costly guard, an idle calibrated machine runs it, the result names that machine", async () => {
  const { spawn } = await import("node:child_process");
  const { markIdle } = await import("../lib/runnerfair.ts");
  const { takeTask } = await import("../lib/stages.ts");
  const { runTaskHere } = await import("../lib/spread.ts");
  const { deviceKey, writeCalibration } = await import("../lib/calibrate.ts");
  const { sdkVersion } = await import("../lib/conditions.ts");
  const guards = [
    // The owner's own guard takes a moment, as real guards take minutes: the peer polls and takes its task first.
    { name: "cheap", command: "sleep 0.5; cat {pkg}/m.json", marginPct: 5, pairs: 2 },
    { name: "costly", command: "sleep 0.2; cat {pkg}/m.json", marginPct: 5, pairs: 2 },
  ];
  const w = await workspace({ trial: { spread: { enabled: true } }, measure: { guards } });
  const sd = w.cfg.stateDir;
  const d = { cfg: w.cfg, ledger: w.ledger, git: w.git, probe: quiet, startRunner: () => {} };
  await submitTrial(d, { lever: "baseline", env: { TPS: "50" } });
  assert.equal(runRunner(w.ws).status, 0);
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 1\n");
  await submitTrial(d, { lever: "win", env: { TPS: "56" } });
  // rig2: calibrated for this SDK, idle, polling; it takes the tasks it may run and runs them here as "rig2".
  writeCalibration(sd, { device: deviceKey(sdkVersion(w.cfg.venv), "rig2"), at: new Date().toISOString(), pairs: 10, metrics: {} } as any);
  let busy = false;
  const ran: string[] = [];
  const peer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      markIdle(sd, "rig2", 1);
      const t = takeTask(sd, (x) => x.owner !== "rig2");
      if (t) ran.push((await runTaskHere({ cfg: w.cfg, t, machine: "rig2", probe: quiet, run: defaultRunner, guards, floors: {} })).result.name);
    } finally {
      busy = false;
    }
  }, 100);
  markIdle(sd, "rig2", 1);
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/trial-run.mjs`, w.ws], { env: { ...process.env, LOOM_DISTRO_TEST: "1", LOOM_DISTRO_FAKE_PROBE: "quiet" } });
  let out = "";
  child.stdout.on("data", (b) => (out += b));
  child.stderr.on("data", (b) => (out += b));
  const code = await new Promise<number | null>((r) => child.on("exit", r));
  clearInterval(peer);
  assert.equal(code, 0, out);
  const res = takeResults(sd).find((x) => x.trial === "t2")?.report;
  assert.deepEqual(ran, ["costly"], `the costly guard ran on the peer\n${out}\n${res?.summary}`);
  assert.equal(res?.status, "kept", res?.summary);
  assert.match(res!.summary, /guard costly .*on rig2: /);
  assert.doesNotMatch(res!.summary, /guard cheap .*on rig2/);
});

test("the tick starts every machine's runner that a queued trial needs, not only the local one; a just-refused runner waits", async () => {
  const { runnersToStart } = await import("../lib/pause.ts");
  const cfg = resolveConfig({ boxes: [{ name: "rig2", host: "u@h2" }, { name: "rig3", host: "u@h3" }], trial: { focusBoxes: { long: ["rig2", "rig3"] } } }, { cwd: "/" });
  const now = Date.parse("2026-11-26T01:20:00Z");
  const st: Record<string, any> = {
    "loom-trials": { state: "running" },
    "loom-trials-rig2": { state: "done", exitCode: 0, startedAt: "2026-11-26T00:28:47Z", seconds: 2400 },
    "loom-trials-rig3": { state: "done", exitCode: 3, startedAt: "2026-11-26T01:15:00Z", seconds: 60 },
  };
  const store = { status: (n: string) => st[n] } as any;
  // t100 (focus long): only the halo runners may take it; rig3 refused (preflight) 4 min ago, so only rig2.
  assert.deepEqual(runnersToStart(cfg, store, [{ focus: "long" }], now).map((j) => j.name), ["loom-trials-rig2"]);
  // Ten minutes later rig3 is tried again.
  assert.deepEqual(runnersToStart(cfg, store, [{ focus: "long" }], now + 10 * 60_000).map((j) => j.name), ["loom-trials-rig2", "loom-trials-rig3"]);
  assert.deepEqual(runnersToStart(cfg, store, [], now), [], "nothing queued: nothing to start");
  st["loom-trials"] = { state: "done", exitCode: 0, startedAt: "2026-11-26T00:00:00Z", seconds: 10 };
  assert.deepEqual(runnersToStart(cfg, store, [{ focus: "long" }], now).map((j) => j.name), ["loom-trials-rig2"], "local may not run a long trial");
  assert.ok(runnersToStart(cfg, store, [{}], now).some((j) => j.name === "loom-trials"));
});

test("shared base commit on top of champion (inkling2 t117->t118 LoopCD 38cf448): failed earlier trial drops ONLY its own edits vs its base, never shared-base files", async () => {
  const w = await asyncWorld();
  // Commit a shared base (like LoopCD 38cf448) on top of champion t1 without making it the champion.
  w.write("loopcd.py", "omega = 0.0\n");
  w.write("shared.py", "base_shared = 1\n");
  await w.git.commitAll("shared base LoopCD");

  // t2 (like t117) edits shared.py and t2_only.py on top of the shared base, does NOT touch loopcd.py.
  w.write("shared.py", "base_shared = 1\nt2_edit = 1\n");
  w.write("t2_only.py", "t2 = 1\n");
  assert.equal((await w.submit("t2 on shared base", { TPS: "45" })).kind, "queued");

  // t3 (like t118) is submitted while t2 is in flight, still carrying loopcd.py (shared base) plus t2's edits and its own other.py.
  w.write("other.py", "o = 1\n");
  assert.equal((await w.submit("t3 on shared base", { TPS: "60" })).kind, "queued");

  // t2 fails (rejected).
  assert.equal((await w.runNext()).status, "rejected");

  // t3 runs: must drop ONLY t2's own edits (shared.py -> shared base, t2_only.py -> removed) and NEVER drop loopcd.py!
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.doesNotMatch(b.summary, /loopcd\.py/, "shared base file loopcd.py must never be attributed to failed t2");
  assert.match(b.summary, /dropped t2's change to (shared\.py, t2_only\.py|t2_only\.py, shared\.py)/);
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "loopcd.py"), "omega = 0.0\n", "shared base loopcd.py preserved");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "shared.py"), "base_shared = 1\n", "shared.py restored to shared base (not champion t1)");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "other.py"), "o = 1\n", "t3's own edit preserved");
});

test("shared base commit (t117->t118 no-op repro): when t3 reverts t2's own files and keeps only the shared base, t3 is NOT rebased back to champion", async () => {
  const w = await asyncWorld();
  w.write("loopcd.py", "omega = 0.0\n");
  await w.git.commitAll("shared base LoopCD");

  // t2 edits kernel.py on top of shared base.
  w.write("kernel.py", "v = 9\n");
  assert.equal((await w.submit("t2 kernel", { TPS: "45" })).kind, "queued");

  // Agent reverts t2's edit back to shared base and submits t3 testing the shared base + env knob.
  w.write("kernel.py", "v = 0\n");
  assert.equal((await w.submit("t3 shared base + knob", { TPS: "60", KNOB: "1" })).kind, "queued");

  assert.equal((await w.runNext()).status, "rejected");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.doesNotMatch(b.summary, /dropped t2's change/, "nothing from t2 was carried");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "loopcd.py"), "omega = 0.0\n", "shared base loopcd.py untouched");
});

test("submitTrial overlap check uses failed/in-flight trial's own head, not champion base (shared base edits do not falsely collide)", async () => {
  const w = await asyncWorld();
  w.write("loopcd.py", "omega = 0.0\n");
  await w.git.commitAll("shared base LoopCD");

  // t2 is in flight editing other.py ONLY (not loopcd.py).
  w.write("other.py", "o = 1\n");
  assert.equal((await w.submit("t2 other", { TPS: "55" })).kind, "queued");

  // Agent edits loopcd.py (changed in shared base vs champion, NOT by t2) -> must NOT be refused as colliding with t2.
  w.write("loopcd.py", "omega = 0.25\n");
  const r = await w.submit("t3 loopcd", { TPS: "60" });
  assert.equal(r.kind, "queued", `should not falsely collide with t2 on shared-base file: ${r.text}`);
});

test("rebaseOntoChampion keeps submitted tree and logs a warning when failed-trial attribution is ambiguous", async () => {
  const { rebaseOntoChampion } = await import("../lib/trial.ts");
  const w = await asyncWorld();
  // Commit H1 on top of champion t1.
  w.write("shared.py", "from_h1 = 1\n");
  const h1 = await w.git.commitAll("H1");
  // t2 frozen on H1, changing shared.py -> "t2_val".
  w.write("shared.py", "t2_val = 1\n");
  assert.equal((await w.submit("t2 on H1", { TPS: "45" })).kind, "queued");
  const t2Item = takeNext(w.cfg.stateDir)!;
  const t2Res = await (await import("../lib/trial.ts")).runFrozen(
    { cfg: w.cfg, run: defaultRunner, ledger: w.ledger, git: w.git, probe: quiet, sleep: async () => {} },
    t2Item.input,
    t2Item.frozen,
  );
  finish(w.cfg.stateDir, t2Item.frozen.trial, t2Res);
  assert.equal(t2Res.status, "rejected");

  // Now commit H2 modifying shared.py differently (so H1 and H2 disagree on shared.py), then create t3 on H2
  // with its own edit (other.py) whose working tree also carries t2_val on shared.py.
  w.write("shared.py", "from_h2 = 2\n");
  const h2 = await w.git.commitAll("H2");
  w.write("shared.py", "t2_val = 1\n");
  w.write("other.py", "o = 9\n");
  const t3Commit = await w.git.snapshot("refs/loom-distro/trials/t3", "t3 on H2");
  const champ = readState(w.cfg.stateDir).champion!;
  const res = await rebaseOntoChampion(
    w.git,
    w.ledger,
    {
      trial: "t3",
      hash: "h3",
      commit: t3Commit,
      head: h2,
      env: {},
      submittedAt: new Date().toISOString(),
      base: { label: champ.label, commit: champ.commit },
      flying: [{ trial: t2Item.frozen.trial, commit: t2Item.frozen.commit, base: champ.commit, head: h1 }],
    },
    champ,
  );
  assert.ok("frozen" in res, "must not refuse on ambiguous attribution");
  assert.equal(res.frozen.commit, t3Commit, "must keep t3's tree as submitted");
  assert.match(res.note ?? "", /warning: ambiguous rebase attribution for shared\.py/);
  assert.equal(fileAt(w, res.frozen.commit, "shared.py"), "t2_val = 1\n", "submitted tree preserved verbatim");
});

test("failed sibling sharing uncommitted working-tree edits (same-tree env variant t117 DB=1 -> t118 DB=0): keeps submitted tree intact", async () => {
  const w = await asyncWorld();
  // Uncommitted working-tree kernel + wiring shared by two sibling env-knob variants (t2 DB=1 fails, t3 DB=0 runs).
  w.write("gen_near_v2.py", "def emit_near(db): return db\n");
  w.write("gen_main.py", "import gen_near_v2\n# INK_FLASH2_NEAR_V2 INK_FLASH2_NEAR_V2_DB\n");
  assert.equal((await w.submit("t2 near DB=1", { TPS: "45", INK_FLASH2_NEAR_V2: "1", INK_FLASH2_NEAR_V2_DB: "1" })).kind, "queued");
  assert.equal((await w.submit("t3 near DB=0", { TPS: "60", INK_FLASH2_NEAR_V2: "1", INK_FLASH2_NEAR_V2_DB: "0" })).kind, "queued");

  assert.equal((await w.runNext()).status, "rejected");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.doesNotMatch(b.summary, /dropped t2's change/, "must not drop shared uncommitted files from same-tree sibling");
  assert.match(b.summary, /sibling variant sharing t2's uncommitted working-tree edits/);
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "gen_near_v2.py"), "def emit_near(db): return db\n");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "gen_main.py"), "import gen_near_v2\n# INK_FLASH2_NEAR_V2 INK_FLASH2_NEAR_V2_DB\n");
});

test("failed sibling with extra edit + env-knob & transitive import dependency: keeps shared needed files, drops only unrelated leftover", async () => {
  const w = await asyncWorld();
  // t2 adds helper_v2.py + gen_main.py (reads MY_FEAT_V2, imports helper_v2) + unrelated_dead.py.
  w.write("helper_v2.py", "def helper(): return 42\n");
  w.write("gen_main.py", "import helper_v2\n# MY_FEAT_V2\n");
  w.write("unrelated_dead.py", "dead = 1\n");
  assert.equal((await w.submit("t2 feat A", { TPS: "45", MY_FEAT_V2: "1" })).kind, "queued");

  // t3 also edits other.py AND keeps MY_FEAT_V2=1 (depends on gen_main.py -> helper_v2.py), NOT unrelated_dead.py.
  w.write("other.py", "o = 2\n");
  assert.equal((await w.submit("t3 feat B", { TPS: "60", MY_FEAT_V2: "1", EXTRA: "1" })).kind, "queued");

  assert.equal((await w.runNext()).status, "rejected");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.match(b.summary, /dropped t2's change to unrelated_dead\.py/, "unrelated leftover still dropped");
  assert.match(b.summary, /kept .*gen_main\.py.*helper_v2\.py.*shared with failed sibling t2/);
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "gen_main.py"), "import helper_v2\n# MY_FEAT_V2\n");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "helper_v2.py"), "def helper(): return 42\n");
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "other.py"), "o = 2\n");
  assert.throws(() => fileAt(w, "refs/loom-distro/trials/t3", "unrelated_dead.py"), "unrelated_dead.py removed");
});

test("failed sibling helper referenced directly by new trial's own edited file is preserved while unrelated failed file is dropped", async () => {
  const w = await asyncWorld();
  w.write("shared_helper.py", "def compute(): return 7\n");
  w.write("bad_only.py", "bad = 1\n");
  assert.equal((await w.submit("t2 bad", { TPS: "45" })).kind, "queued");

  // t3 edits other.py to import shared_helper (no env knob involved).
  w.write("other.py", "import shared_helper\no = shared_helper.compute()\n");
  assert.equal((await w.submit("t3 uses shared_helper", { TPS: "60" })).kind, "queued");

  assert.equal((await w.runNext()).status, "rejected");
  const b = await w.runNext();
  assert.equal(b.status, "kept", b.summary);
  assert.match(b.summary, /dropped t2's change to bad_only\.py/);
  assert.match(b.summary, /kept shared_helper\.py shared with failed sibling t2/);
  assert.equal(fileAt(w, "refs/loom-distro/trials/t3", "shared_helper.py"), "def compute(): return 7\n");
  assert.throws(() => fileAt(w, "refs/loom-distro/trials/t3", "bad_only.py"));
});
