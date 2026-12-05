// Per-job memory cap (lib/memcap.ts, lib/jobs.ts, lib/spread.ts, lib/exec.ts):
// wrap local jobs on Linux in systemd-run --user --scope MemoryMax + MemorySwapMax=0 + oom_score_adj=1000,
// falling back to plain spawn off Linux or when systemd-run is unavailable.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/memcap.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { JobStore } from "../lib/jobs.ts";
import { DEFAULT_MEMORY_MAX, formatMemoryMax, hasSystemdRun, scopedShellLine, shouldAutoCapExec, wrapMemoryCap } from "../lib/memcap.ts";
import { runGateHere } from "../lib/spread.ts";
import { tmp } from "./helpers.ts";

const waitFor = async (f: () => boolean, ms = 15_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until && !f()) await new Promise((r) => setTimeout(r, 50));
  return f();
};

test("config jobs.memoryMaxGB defaults to 24G and formatMemoryMax normalizes numbers, strings and disable values", () => {
  const cfg = resolveConfig({}, { cwd: tmp("cfg-") });
  assert.equal(cfg.jobs.memoryMaxGB, "24G");
  assert.equal(formatMemoryMax(undefined), DEFAULT_MEMORY_MAX);
  assert.equal(formatMemoryMax(24), "24G");
  assert.equal(formatMemoryMax("32"), "32G");
  assert.equal(formatMemoryMax("128M"), "128M");
  assert.equal(formatMemoryMax(0), undefined);
  assert.equal(formatMemoryMax(false), undefined);
  assert.equal(formatMemoryMax("0"), undefined);
});

test("wrapMemoryCap wraps bash and arbitrary commands in systemd-run --user --scope with MemorySwapMax=0 and oom_score_adj=1000", () => {
  const w1 = wrapMemoryCap("bash", ["-c", "echo hi"], { platform: "linux", useSystemdRun: true, memoryMax: 24 });
  assert.equal(w1.capped, true);
  assert.equal(w1.cmd, "systemd-run");
  assert.deepEqual(w1.args.slice(0, 8), ["--user", "--scope", "-q", "-p", "MemoryMax=24G", "-p", "MemorySwapMax=0", "--"]);
  assert.equal(w1.args[8], "bash");
  assert.equal(w1.args[9], "-c");
  assert.match(w1.args[10], /echo 1000 > \/proc\/self\/oom_score_adj/);
  assert.match(w1.args[10], /echo hi/);

  const w2 = wrapMemoryCap("python3", ["script.py", "--flag"], { platform: "linux", useSystemdRun: true });
  assert.equal(w2.capped, true);
  assert.equal(w2.cmd, "systemd-run");
  assert.deepEqual(w2.args.slice(0, 8), ["--user", "--scope", "-q", "-p", "MemoryMax=24G", "-p", "MemorySwapMax=0", "--"]);
  assert.equal(w2.args[8], "bash");
  assert.equal(w2.args[9], "-c");
  assert.match(w2.args[10], /echo 1000 > \/proc\/self\/oom_score_adj.*exec "\$@"/);
  assert.deepEqual(w2.args.slice(11), ["_", "python3", "script.py", "--flag"]);
});

test("wrapMemoryCap and scopedShellLine fall back to plain spawn on Windows, macOS, or when systemd-run is missing", () => {
  for (const platform of ["win32", "darwin"]) {
    assert.equal(hasSystemdRun({ platform }), false);
    const w = wrapMemoryCap("python3", ["a.py"], { platform });
    assert.deepEqual(w, { cmd: "python3", args: ["a.py"], capped: false });
    const s = scopedShellLine("echo hi", { platform });
    assert.equal(s.capped, false);
    assert.ok(!s.line.includes("systemd-run"));
    assert.ok(!s.line.includes("oom_score_adj"));
  }
  const missing = wrapMemoryCap("python3", ["a.py"], { platform: "linux", useSystemdRun: false });
  assert.deepEqual(missing, { cmd: "python3", args: ["a.py"], capped: false });
  const missingShell = scopedShellLine("echo hi", { platform: "linux", useSystemdRun: false });
  assert.equal(missingShell.capped, false);
  assert.ok(!missingShell.line.includes("systemd-run"));
  assert.match(missingShell.line, /echo 1000 > \/proc\/self\/oom_score_adj/);
});

test("shouldAutoCapExec caps shells, python and reapOnExit workloads, not tiny git plumbing", () => {
  assert.equal(shouldAutoCapExec("bash", {}), true);
  assert.equal(shouldAutoCapExec("/usr/bin/python3", {}), true);
  assert.equal(shouldAutoCapExec("custom-bin", { reapOnExit: true }), true);
  assert.equal(shouldAutoCapExec("git", {}), false);
  assert.equal(shouldAutoCapExec("bash", { memoryMax: false }), false);
});

test("Linux live scope: JobStore sets oom_score_adj=1000 and cgroup MemoryMax kills only the runaway job (exit 137)", { skip: !hasSystemdRun() }, async () => {
  const d = tmp("memcap-job-");
  const store = new JobStore(path.join(d, "jobs"));
  // 1. Verify oom_score_adj=1000 and scope cgroup on a normal job.
  store.start({ name: "check-adj", cmd: "cat /proc/self/oom_score_adj; cat /proc/self/cgroup", cwd: d, memoryMax: "128M" });
  assert.ok(await waitFor(() => store.status("check-adj")?.state !== "running"), "check-adj finishes");
  const st1 = store.status("check-adj")!;
  assert.equal(st1.state, "done");
  assert.equal(st1.exitCode, 0);
  const log1 = fs.readFileSync(path.join(d, "jobs", "check-adj.log"), "utf-8");
  assert.match(log1, /^1000$/m, `expected oom_score_adj=1000 in log:\n${log1}`);
  assert.match(log1, /\.scope/m, `expected transient systemd .scope in log:\n${log1}`);

  // 2. Verify a runaway allocator inside MemoryMax=64M dies alone with exit 137 while the test process survives.
  store.start({
    name: "oom-child",
    cmd: `python3 -c 'a = bytearray(200 * 1024 * 1024); a[0] = 1'`,
    cwd: d,
    memoryMax: "64M",
  });
  assert.ok(await waitFor(() => store.status("oom-child")?.state !== "running"), "oom-child exits");
  const st2 = store.status("oom-child")!;
  assert.equal(st2.state, "failed");
  assert.equal(st2.exitCode, 137, `expected OOM kill exit 137, got ${st2.exitCode}`);
});

test("Linux live scope: defaultRunner and spread runGateHere set oom_score_adj=1000 and enforce MemoryMax", { skip: !hasSystemdRun() }, async () => {
  const r1 = await defaultRunner("bash", ["-c", "cat /proc/self/oom_score_adj"], { memoryMax: "128M" });
  assert.equal(r1.code, 0);
  assert.equal(r1.stdout.trim(), "1000");

  const rOom = await defaultRunner("python3", ["-c", "a = bytearray(200 * 1024 * 1024); a[0] = 1"], { memoryMax: "64M" });
  assert.ok(rOom.code === null || rOom.code === 137, `expected SIGKILL (null or 137) from defaultRunner OOM, got ${rOom.code}`);
  assert.notEqual(rOom.code, 0);

  const rOomShell = await defaultRunner("bash", ["-c", `python3 -c 'a = bytearray(200 * 1024 * 1024); a[0] = 1'`], { memoryMax: "64M" });
  assert.ok(rOomShell.code === 137 || rOomShell.code === null, `expected OOM kill (137 or null), got ${rOomShell.code}`);
  assert.notEqual(rOomShell.code, 0);

  const ws = tmp("memcap-spread-");
  const outFile = path.join(ws, "adj.txt");
  const cfg = resolveConfig({
    jobs: { memoryMaxGB: "128M" },
    commands: { gate: `cat /proc/self/oom_score_adj > ${outFile}` },
  }, { cwd: ws });
  const outcome = await runGateHere({
    cfg,
    machine: "local",
    pollMs: 100,
    wantsMachine: () => false,
    t: {
      id: "g1",
      trial: "t1",
      kind: "gate",
      regime: "gate",
      owner: "rig2",
      trialPkg: ws,
      champPkg: ws,
      env: {},
      vars: { label: "t1", src: ws, hash: "abc" },
      postedAt: new Date().toISOString(),
    } as any,
  });
  assert.equal(outcome, "done");
  assert.equal(fs.readFileSync(outFile, "utf-8").trim(), "1000");
});
