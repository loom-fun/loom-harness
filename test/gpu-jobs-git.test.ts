// GPU preflight (refuse when the GPU is not ours), background jobs, git snapshots.
// No GPU: processes, sysfs and the clock are all injected.
//
//   node --test test/gpu-jobs-git.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { type Probe, type Proc, listProcs, newGpuProcs, preflight, waitCool } from "../lib/gpu.ts";
import { JobStore } from "../lib/jobs.ts";
import { fakeRunner, sleepNone, tmp } from "./helpers.ts";

const cfg = resolveConfig({ workspace: "/w", gpu: { markers: ["/w/state/qualify.running"] } }, { cwd: "/w", home: "/h" });
const proc = (pid: number, comm: string, etimes = 600): Proc => ({ pid, ppid: 1, etimes, comm, args: comm });
const probe = (o: Partial<{ procs: Proc[]; busy: number[]; temp: number; files: string[]; mem: number }> = {}): Probe => ({
  procs: async () => o.procs ?? [],
  busy: () => o.busy ?? [3],
  tempC: () => o.temp,
  exists: (p) => (o.files ?? []).includes(p),
  memAvailableBytes: () => o.mem ?? 100 * 2 ** 30,
});

test("a quiet machine passes preflight", async () => {
  assert.deepEqual(await preflight(cfg, probe()), { ok: true, refusals: [] });
});

test("someone else's loom-serve or llama-server is a refusal that names the pid", async () => {
  const r = await preflight(cfg, probe({ procs: [proc(4242, "loom-serve", 3600), proc(1, "bash")] }));
  assert.equal(r.ok, false);
  assert.match(r.refusals[0], /loom-serve \(pid 4242, running 60 min\).*not ours/);
});

test("our own server is not a refusal", async () => {
  const r = await preflight(cfg, probe({ procs: [proc(4242, "loom-serve")] }), new Set([4242]));
  assert.equal(r.ok, true);
});

test("gpu.reapGateOrphans: a loom-serve a dead gate left (gate_sc_* deployment, reparented, cwd this workspace) is stopped by pid before preflight; nothing else is touched", async () => {
  const { gateOrphans } = await import("../lib/gpu.ts");
  const { readEvents } = await import("../lib/events.ts");
  const ws = tmp("ws-");
  const c = resolveConfig({ workspace: ws, gpu: { reapGateOrphans: true } }, { cwd: ws, home: "/h" });
  const srv = (pid: number, ppid: number, model: string): Proc => ({ pid, ppid, etimes: 2820, comm: "loom-serve", args: `/v/bin/loom-serve --model=${model} --device=amdgpu://?x --pool_backing=fixed --listen=127.0.0.1:4100` });
  const procs: Proc[] = [
    { pid: 900, ppid: 1, etimes: 9e4, comm: "systemd", args: "/usr/lib/systemd/systemd --user" },
    srv(91877, 900, "/tmp/gate_sc_4kjajw_m/dep_lg_d0_d0.json"), // the orphan: reparented to the systemd subreaper
    srv(91900, 1, "/tmp/gate_sc_abc/dep_t1_d3_d3.json"), // reparented to init, but another workspace's
    srv(91901, 5000, "/tmp/gate_sc_def/dep_t1_d0_d0.json"), // its gate is alive (parent 5000)
    srv(91902, 1, "/w/pkg/model.json"), // reparented, but not a gate's deployment
    { pid: 5000, ppid: 1, etimes: 60, comm: "python3", args: "python3 scripts/gate_self_consistency.py pkg --kit kit" },
  ];
  const cwd = (pid: number) => (pid === 91900 ? "/other/ws" : ws);
  assert.deepEqual(gateOrphans(procs, ws, cwd).map((p) => p.pid), [91877]);
  const killed: Array<[number, string]> = [];
  let live = new Set(procs.map((p) => p.pid));
  const pr: Probe = { procs: async () => procs.filter((p) => live.has(p.pid)), busy: () => [1], tempC: () => 40, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30, cwdOf: cwd, kill: (pid, sig) => { killed.push([pid, sig]); live.delete(pid); }, alive: (pid) => live.has(pid) };
  const r = await preflight(c, pr);
  assert.deepEqual(killed, [[91877, "SIGTERM"]], "only the orphan, by pid, SIGTERM first");
  assert.equal(r.ok, false, "the others still refuse as before");
  assert.match(r.refusals.join("\n"), /pid 91900.*not ours/);
  assert.doesNotMatch(r.refusals.join("\n"), /91877/);
  assert.match(readEvents(c.stateDir).at(-1)!.text, /^reaped a loom-serve a dead self-consistency gate left running: pid 91877, 47 min, \/tmp\/gate_sc_4kjajw_m\/dep_lg_d0_d0\.json \(gpu\.reapGateOrphans\)$/);
  // Off (the default): nothing is killed; the orphan refuses as "not ours".
  killed.length = 0;
  live = new Set(procs.map((p) => p.pid));
  const off = await preflight(resolveConfig({ workspace: ws }, { cwd: ws, home: "/h" }), pr);
  assert.deepEqual(killed, []);
  assert.match(off.refusals.join("\n"), /pid 91877.*not ours/);
});

test("a qualify marker, a busy GPU and low memory each refuse", async () => {
  assert.match((await preflight(cfg, probe({ files: ["/w/state/qualify.running"] }))).refusals[0], /owns the GPU/);
  assert.match((await preflight(cfg, probe({ busy: [90] }))).refusals[0], /90% busy/);
  assert.match((await preflight(cfg, probe({ mem: 2 * 2 ** 30 }))).refusals[0], /GiB of memory available/);
});

test("waitCool waits until the temperature drops, or gives up", async () => {
  let t = 70;
  const p: Probe = { ...probe(), tempC: () => t };
  const sleep = async () => {
    t -= 5;
  };
  const ok = await waitCool(p, { maxC: 60, timeoutS: 100 }, sleep, 10);
  assert.deepEqual([ok.ok, ok.tempC, ok.waitedS], [true, 60, 20]);
  t = 90;
  const no = await waitCool({ ...p, tempC: () => 90 }, { maxC: 60, timeoutS: 30 }, sleepNone, 10);
  assert.equal(no.ok, false);
});

test("listProcs parses ps output; newGpuProcs finds only what appeared", async () => {
  const { run } = fakeRunner([[/^ps /, () => ({ stdout: "  10     1   500 bash bash -l\n  77    10    30 loom-serve loom-serve --model=x\n" })]]);
  const after = await listProcs(run);
  assert.equal(after.length, 2);
  assert.deepEqual(newGpuProcs([proc(10, "bash")], after).map((p) => p.pid), [77]);
  assert.deepEqual(newGpuProcs(after, after), []);
});

test("a job runs detached, finishes, and reports exit code and log tail", async () => {
  const store = new JobStore(tmp("jobs-"));
  store.start({ name: "echo1", cmd: "echo hello; echo oops >&2; exit 0", cwd: "/tmp" });
  for (let i = 0; i < 100 && store.status("echo1")?.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
  const st = store.status("echo1")!;
  assert.equal(st.state, "done");
  assert.match(store.tail("echo1"), /hello/);
  assert.match(store.tail("echo1"), /oops/);
});

test("a failing job is 'failed' with its exit code, and is announced once", async () => {
  const store = new JobStore(tmp("jobs-"));
  store.start({ name: "bad", cmd: "exit 7", cwd: "/tmp" });
  for (let i = 0; i < 100 && store.status("bad")?.state === "running"; i++) await new Promise((r) => setTimeout(r, 50));
  assert.deepEqual([store.status("bad")!.state, store.status("bad")!.exitCode], ["failed", 7]);
  assert.equal(store.takeFinished().length, 1);
  assert.equal(store.takeFinished().length, 0);
});

test("stop ends a running job's whole process group, and only that job", async () => {
  const store = new JobStore(tmp("jobs-"));
  store.start({ name: "sleeper", cmd: "sleep 60 & sleep 60", cwd: "/tmp" });
  store.start({ name: "other", cmd: "sleep 60", cwd: "/tmp" });
  assert.equal(await store.stop("sleeper", 2000), true);
  assert.notEqual(store.status("sleeper")!.state, "running");
  assert.equal(store.status("other")!.state, "running");
  await store.stop("other", 2000);
  assert.equal(await store.stop("never-started"), false);
});

test("a job cannot be started twice while running, and names are validated", async () => {
  const store = new JobStore(tmp("jobs-"));
  store.start({ name: "a", cmd: "sleep 5", cwd: "/tmp" });
  assert.throws(() => store.start({ name: "a", cmd: "true", cwd: "/tmp" }), /already running/);
  assert.throws(() => store.start({ name: "../evil", cmd: "true", cwd: "/tmp" }), /job name/);
  await store.stop("a", 2000);
});

async function repo() {
  const dir = tmp("git-");
  const git = new Git(defaultRunner, dir);
  await defaultRunner("git", ["init", "-q"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), "pkgs/\n");
  fs.writeFileSync(path.join(dir, "k.py"), "a = 1\n");
  await git.commitAll("base");
  return { dir, git };
}

test("sourceHash changes with content and salt, ignores ignored files", async () => {
  const { dir, git } = await repo();
  const h0 = await git.sourceHash("env1");
  assert.equal(await git.sourceHash("env1"), h0);
  assert.notEqual(await git.sourceHash("env2"), h0);
  fs.mkdirSync(path.join(dir, "pkgs"));
  fs.writeFileSync(path.join(dir, "pkgs/big.bin"), "x");
  assert.equal(await git.sourceHash("env1"), h0);
  fs.writeFileSync(path.join(dir, "k.py"), "a = 2\n");
  assert.notEqual(await git.sourceHash("env1"), h0);
  fs.writeFileSync(path.join(dir, "new.py"), "b = 1\n"); // untracked counts
  const h2 = await git.sourceHash("env1");
  fs.writeFileSync(path.join(dir, "new.py"), "b = 2\n");
  assert.notEqual(await git.sourceHash("env1"), h2);
});

test("snapshot saves the working tree under a ref without touching tree, index or branch", async () => {
  const { dir, git } = await repo();
  fs.writeFileSync(path.join(dir, "k.py"), "a = 99\n");
  fs.writeFileSync(path.join(dir, "new.py"), "n = 1\n");
  const head = await git.head();
  const snap = await git.snapshot("refs/loom-distro/trials/1", "trial 1");
  assert.notEqual(snap, head);
  assert.equal(await git.head(), head);
  assert.equal(fs.readFileSync(path.join(dir, "k.py"), "utf-8"), "a = 99\n");
  const show = await defaultRunner("git", ["show", `${snap}:k.py`], { cwd: dir });
  assert.equal(show.stdout, "a = 99\n");
  const status = await defaultRunner("git", ["status", "--porcelain"], { cwd: dir });
  assert.match(status.stdout, /k\.py/); // still dirty: nothing was staged or committed
});

test("restore returns tracked files to a revision and removes stray new files", async () => {
  const { dir, git } = await repo();
  const base = (await git.head())!;
  fs.writeFileSync(path.join(dir, "k.py"), "a = 99\n");
  fs.writeFileSync(path.join(dir, "new.py"), "n = 1\n");
  await git.restore(base);
  assert.equal(fs.readFileSync(path.join(dir, "k.py"), "utf-8"), "a = 1\n");
  assert.equal(fs.existsSync(path.join(dir, "new.py")), false);
});

test("cleanup stops only the GPU processes this run started: by its marker, or as a descendant where the marker cannot be read", async () => {
  const { spawn } = await import("node:child_process");
  const { RUN_MARKER, carriesMarker, ourNewGpuProcs } = await import("../lib/gpu.ts");
  // Real processes for the marker check (their names do not matter: the Proc rows below give them GPU names).
  const mine = spawn("sleep", ["5"], { env: { ...process.env, [RUN_MARKER]: "t7-1" } });
  const theirs = spawn("sleep", ["5"], { env: { ...process.env } });
  try {
    assert.equal(carriesMarker(mine.pid!, "t7-1"), true);
    assert.equal(carriesMarker(theirs.pid!, "t7-1"), false);
    assert.equal(carriesMarker(999_999_9, "t7-1"), undefined);
    const after = [
      { pid: mine.pid!, ppid: 1, etimes: 1, comm: "loom-serve", args: "orphaned server of this trial" },
      { pid: theirs.pid!, ppid: 1, etimes: 1, comm: "loom-serve", args: "another session's calibration server" },
      { pid: 999_999_8, ppid: 999_999_7, etimes: 1, comm: "llama-server", args: "no /proc entry: judged by ancestry" },
      { pid: 999_999_7, ppid: process.pid, etimes: 1, comm: "bash", args: "" },
    ];
    assert.deepEqual(ourNewGpuProcs([], after, "t7-1").map((p) => p.pid).sort(), [mine.pid!, 999_999_8].sort());
  } finally {
    mine.kill();
    theirs.kill();
  }
});

test("preflight with a wait re-samples a transient busy GPU; someone else's process refuses at once", async () => {
  const { preflight } = await import("../lib/gpu.ts");
  const { resolveConfig } = await import("../lib/config.ts");
  const cfg = resolveConfig({ gpu: { busyWaitS: 60 } }, { cwd: "/" });
  let n = 0;
  const waits: number[] = [];
  const probe = { procs: async () => [], busy: () => [++n <= 2 ? 66 : 1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  const ok = await preflight(cfg, probe, new Set(), new Set(), { sleep: async (ms) => void waits.push(ms) });
  assert.equal(ok.ok, true, "the previous server's shutdown passed");
  assert.deepEqual(waits, [5000, 5000]);
  const foreign = { ...probe, busy: () => [66], procs: async () => [{ pid: 42, ppid: 1, etimes: 600, comm: "llama-server", args: "x" }] };
  const no = await preflight(cfg, foreign, new Set(), new Set(), { sleep: async () => assert.fail("must not wait for someone else's run") });
  assert.equal(no.ok, false);
  const still = await preflight(cfg, { ...probe, busy: () => [90] }, new Set(), new Set(), { sleep: async () => {} });
  assert.match(still.refusals[0], /GPU is 90% busy/, "refused after the wait");
});

test("a server any trial of this harness started is ours even after its parent is gone (it is shutting down, not another run)", async () => {
  const { foreignGpu } = await import("../lib/gpu.ts");
  const procs = [{ pid: 4242, ppid: 1, etimes: 5, comm: "loom-serve", args: "x" }, { pid: 42, ppid: 1, etimes: 600, comm: "llama-server", args: "y" }];
  const marked = (pid: number) => pid === 4242;
  assert.deepEqual(foreignGpu(procs, new Set(), new Set(), marked).map((p) => p.pid), [42]);
});

test("a queued trial waits out someone else's run (waitHard) and says so once; past maxS it gives up", async () => {
  const { preflight } = await import("../lib/gpu.ts");
  const { resolveConfig } = await import("../lib/config.ts");
  const cfg = resolveConfig({}, { cwd: "/" });
  let n = 0;
  const said: string[][] = [];
  const probe = { procs: async () => (++n <= 3 ? [{ pid: 42, ppid: 1, etimes: 600, comm: "llama-server", args: "y" }] : []), busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  const ok = await preflight(cfg, probe, new Set(), new Set(), { sleep: async () => {}, stepS: 10, maxS: 1800, waitHard: true, onWait: (r) => void said.push(r) });
  assert.equal(ok.ok, true, "it ran once the other run ended");
  assert.equal(said.length, 1);
  assert.match(said[0][0], /llama-server \(pid 42.*not ours/);
  const forever = { ...probe, procs: async () => [{ pid: 42, ppid: 1, etimes: 600, comm: "llama-server", args: "y" }] };
  let sleeps = 0;
  const no = await preflight(cfg, forever, new Set(), new Set(), { sleep: async () => void sleeps++, stepS: 10, maxS: 60, waitHard: true });
  assert.equal(no.ok, false);
  assert.equal(sleeps, 6, "60 s in 10 s steps");
});
