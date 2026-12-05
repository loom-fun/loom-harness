// Process tags (lib/proctag.ts): a stopped job, a timed-out command and a killed box command also stop what they started
// in a new session (two qwen35 gate servers outlived their gate on rig3, 2026-11-26); the box preflight finds such
// foreign servers.
//
//   node --test test/proctag.test.ts

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { carriesTag, tagValue, taggedPids } from "../lib/proctag.ts";
import { tmp } from "./helpers.ts";

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitFor = async (f: () => boolean, ms = 10_000) => {
  const until = Date.now() + ms;
  while (Date.now() < until && !f()) await new Promise((r) => setTimeout(r, 50));
  return f();
};
const readPid = async (file: string) => (await waitFor(() => fs.existsSync(file) && fs.readFileSync(file, "utf-8").trim() !== "")) && Number(fs.readFileSync(file, "utf-8").trim());

test("tags: appended to inherited ones, matched as whole entries; taggedPids reads environ blocks", () => {
  assert.equal(tagValue({}, "a.1"), "a.1");
  assert.equal(tagValue({ LOOM_PROC_TAGS: "job.x" }, "a.1"), "job.x:a.1");
  assert.ok(carriesTag("PATH=/bin\0LOOM_PROC_TAGS=job.x:a.1\0", "job.x"));
  assert.ok(carriesTag("LOOM_PROC_TAGS=job.x:a.1", "a.1"));
  assert.ok(!carriesTag("LOOM_PROC_TAGS=job.x:a.12\0", "a.1"));
  const root = tmp("proc-");
  for (const [pid, env] of [["101", "LOOM_PROC_TAGS=t.1\0"], ["102", "X=1\0"], ["103", "LOOM_PROC_TAGS=o:t.1\0"]]) {
    fs.mkdirSync(path.join(root, pid));
    fs.writeFileSync(path.join(root, pid, "environ"), env);
  }
  fs.mkdirSync(path.join(root, "self"));
  assert.deepEqual(taggedPids("t.1", { procRoot: root }).sort(), [101, 103]);
  assert.deepEqual(taggedPids("t.1", { procRoot: root, exclude: [103] }), [101]);
});

test("a stopped job also stops what it started in its own session (a gate's server)", async () => {
  const { JobStore } = await import("../lib/jobs.ts");
  const d = tmp("jobs-");
  const pidFile = path.join(d, "srv.pid");
  const store = new JobStore(path.join(d, "jobs"));
  store.start({ name: "gate", cmd: `setsid sleep 300 & echo $! > ${pidFile}; sleep 300`, cwd: d });
  const srv = await readPid(pidFile);
  assert.ok(srv && alive(srv), "the server runs in its own session");
  assert.equal(await store.stop("gate", 2000), true);
  assert.ok(await waitFor(() => !alive(srv as number)), "the server is stopped with its job");
});

test("a command that times out also stops what it started in a new session", async () => {
  const { defaultRunner } = await import("../lib/exec.ts");
  const d = tmp("exec-");
  const pidFile = path.join(d, "srv.pid");
  const r = await defaultRunner("bash", ["-c", `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; sleep 300`], { timeoutMs: 800 });
  assert.equal(r.timedOut, true);
  const srv = await readPid(pidFile);
  assert.ok(srv && (await waitFor(() => !alive(srv as number))), "the server is stopped with the command");
});

test("a killed box command (preemption, a stopped runner) also stops what it started in its own session on the box", async () => {
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const pidFile = path.join(remote, "srv.pid");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh-remote.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] }));
  const exec = new URL("../scripts/box-exec.mjs", import.meta.url).pathname;
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", exec, ws, "b1", `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; sleep 300`], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  const srv = await readPid(pidFile);
  assert.ok(srv && alive(srv), "the box command's server runs in its own session");
  process.kill(-child.pid!, "SIGTERM"); // spread.ts kill(): the local box-exec's group
  assert.ok(await waitFor(() => !alive(srv as number), 15_000), "the remote watcher reaps the tagged server");
});

test("box preflight: a model server running with no lock holder is foreign (the runner takes no trial); with a holder it is that run's", async () => {
  const { foreignServers } = await import("../lib/boxpreflight.ts");
  const { resolveConfig } = await import("../lib/config.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const ws = tmp("ws-");
  const remote = tmp("box-");
  const name = `loom-serve-t${process.pid}`;
  const raw = { trial: { foreignServers: name }, boxes: [{ name: "b1", host: "u@box", sshBin: new URL("./fixtures/fake-ssh.sh", import.meta.url).pathname, pathMap: { [ws]: remote } }] };
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
  const cfg = resolveConfig(raw, { cwd: ws });
  assert.equal(await foreignServers(cfg, "b1", defaultRunner), undefined, "none running");
  const srv = spawn("bash", ["-c", `exec -a ${name} sleep 60`], { stdio: "ignore", detached: true });
  try {
    await waitFor(() => fs.existsSync(`/proc/${srv.pid}/cmdline`) && fs.readFileSync(`/proc/${srv.pid}/cmdline`, "utf-8").startsWith(name));
    const found = await foreignServers(cfg, "b1", defaultRunner);
    assert.match(found ?? "", new RegExp(`1 model server\\(s\\) running on b1 with no lock holder .*pid ${srv.pid} \\(parent \\d+, 0 min\\): ${name} 60`));
    // A holder of the box's GPU: its run's servers are not foreign.
    const holders = path.join(cfg.stateDir, "gpu", "b1", "holders");
    fs.mkdirSync(holders, { recursive: true });
    fs.writeFileSync(path.join(holders, "x.json"), JSON.stringify({ id: "x", who: "runner", purpose: "t1", priority: "trial", pid: process.pid, host: (await import("node:os")).hostname(), since: new Date().toISOString() }));
    assert.equal(await foreignServers(cfg, "b1", defaultRunner), undefined);
    assert.equal(await foreignServers({ ...cfg, trial: { ...cfg.trial, foreignServers: "" } }, "b1", defaultRunner), undefined, "off");
  } finally {
    process.kill(-srv.pid!, "SIGKILL");
  }
});

test("defaultRunner with reapOnExit reaps a new-session orphan left when the command exits normally or crashes", async () => {
  const { defaultRunner } = await import("../lib/exec.ts");
  const d = tmp("exec-exit-");
  const pidFile = path.join(d, "srv.pid");
  const r = await defaultRunner(
    "bash",
    ["-c", `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; exit 1`],
    { cwd: d, reapOnExit: true },
  );
  assert.equal(r.code, 1);
  const srv = await readPid(pidFile);
  assert.ok(srv && (await waitFor(() => !alive(srv as number), 10_000)), "orphan server reaped when child exited");
});

test("remoteExecScript watcher survives SIGHUP (sshd teardown) and reaps its setsid server, and clean exit reaps orphans", async () => {
  const { remoteExecScript } = await import("../lib/box.ts");
  const d = tmp("remote-hup-");
  const pidFile = path.join(d, "srv.pid");
  const script = remoteExecScript({
    cwd: d,
    tag: `test-hup-${process.pid}`,
    cmd: `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; sleep 300`,
  });
  // Simulate sshd tearing down the remote shell with SIGHUP + closed stdin while the setsid workload is running.
  const child = spawn("bash", ["-c", script], { stdio: ["pipe", "ignore", "ignore"], detached: true });
  const srv = await readPid(pidFile);
  assert.ok(srv && alive(srv), "setsid server started");
  child.stdin.end();
  try {
    process.kill(-child.pid!, "SIGHUP");
  } catch {
    // already exited
  }
  assert.ok(await waitFor(() => !alive(srv as number), 12_000), "setsid watcher survived SIGHUP and reaped server");

  // Clean exit leaving a detached orphan: remoteExecScript must also reap it before returning.
  const pidFile2 = path.join(d, "srv2.pid");
  const script2 = remoteExecScript({
    cwd: d,
    tag: `test-exit-${process.pid}`,
    cmd: `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile2}; exit 0`,
  });
  const child2 = spawn("bash", ["-c", script2], { stdio: ["pipe", "ignore", "ignore"] });
  await new Promise((res) => child2.on("close", res));
  const srv2 = await readPid(pidFile2);
  assert.ok(srv2 && (await waitFor(() => !alive(srv2 as number), 10_000)), "orphan reaped on clean remote exit");
});

test("JobStore.stop remote fallback reaps active box-exec remote tag even if box-exec was SIGKILLed", async () => {
  const { JobStore } = await import("../lib/jobs.ts");
  const { recordRemoteTag } = await import("../lib/box.ts");
  const d = tmp("job-remote-");
  const sd = path.join(d, "state");
  const store = new JobStore(path.join(sd, "jobs"));
  const srvPidFile = path.join(d, "remote-srv.pid");
  const remoteTag = `bx-fake-${process.pid}`;
  // Start a local job so JobStore has a live job + tag.
  const st = store.start({ name: "finish", cmd: "sleep 300", cwd: d });
  // Spawn a separate process representing a remote server on a box carrying remoteTag (NOT the local job's tag!).
  const remoteSrv = spawn("bash", ["-c", `setsid env LOOM_PROC_TAGS=${remoteTag} sleep 300 >/dev/null 2>&1 & echo $! > ${srvPidFile}`], { stdio: "ignore" });
  await new Promise((res) => remoteSrv.on("close", res));
  const srv = await readPid(srvPidFile);
  assert.ok(srv && alive(srv), "simulated remote server is alive");
  // Record active remote tag linked to the job's tag (as box-exec.mjs does).
  recordRemoteTag(sd, {
    box: "b1",
    host: "u@box",
    sshBin: new URL("./fixtures/fake-ssh-remote.sh", import.meta.url).pathname,
    sshArgs: [],
    tag: remoteTag,
    jobTags: st.tag,
    pid: 999999,
    startedAt: new Date().toISOString(),
  });
  assert.equal(await store.stop("finish", 2000), true);
  assert.ok(await waitFor(() => !alive(srv as number), 10_000), "JobStore.stop fallback reaped the active remote tag");
});

test("spread runGateHere preemption reaps a new-session server started by the local gate", async () => {
  const { runGateHere } = await import("../lib/spread.ts");
  const { resolveConfig } = await import("../lib/config.ts");
  const ws = tmp("spread-reap-");
  const pidFile = path.join(ws, "gate-srv.pid");
  const cfg = resolveConfig({
    commands: {
      gate: `setsid sleep 300 >/dev/null 2>&1 & echo $! > ${pidFile}; sleep 300`,
    },
  }, { cwd: ws });
  let preempt = false;
  const p = runGateHere({
    cfg,
    machine: "local",
    pollMs: 100,
    wantsMachine: () => preempt,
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
  const srv = await readPid(pidFile);
  assert.ok(srv && alive(srv), "gate started a new-session server");
  preempt = true;
  const outcome = await p;
  assert.equal(outcome, "preempted");
  assert.ok(await waitFor(() => !alive(srv as number), 10_000), "preempted spread gate reaped its new-session server");
});

test("structural never-kill-by-name lint: no harness script or lib spawns pkill, killall, or taskkill /IM", () => {
  const root = path.resolve(import.meta.dirname, "..");
  const bad: string[] = [];
  const forbidden = /\b(pkill|killall)\b|taskkill\s+\/IM\b/i;
  for (const dir of ["scripts", "lib"]) {
    const walk = (d: string) => {
      for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, ent.name);
        if (ent.isDirectory()) walk(p);
        else if (/\.(ts|mjs|js|py|sh)$/.test(ent.name)) {
          const rel = path.relative(root, p);
          // Skip lib/doctor.ts & lib/guard.ts which intentionally contain regexes forbidding user commands from pkill/killall!
          if (rel === "lib/doctor.ts" || rel === "lib/guard.ts") continue;
          const lines = fs.readFileSync(p, "utf-8").split("\n");
          lines.forEach((ln, idx) => {
            const trimmed = ln.trim();
            if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("#")) return;
            if (forbidden.test(ln)) bad.push(`${rel}:${idx + 1}: ${trimmed.slice(0, 100)}`);
          });
        }
      }
    };
    walk(path.join(root, dir));
  }
  assert.deepEqual(bad, [], `Found forbidden kill-by-name in harness source: ${bad.join("; ")}`);
});
