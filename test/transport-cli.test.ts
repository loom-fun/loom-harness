// The "cli" transport (lib/transport-cli.ts): a machine driven by an external CLI from config, queued on the harness's
// GPU lock, with the CLI's own failures mapped onto box-run's exit codes. Every process call goes through a fake spawn.
//
//   node --test test/transport-cli.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { gpuStatus, release, tryAcquire } from "../lib/gpulock.ts";
import { cliTransport, fillArgv, jobName, tailWithContract } from "../lib/transport-cli.ts";
import { getTransport } from "../lib/transport.ts";
import { tmp } from "./helpers.ts";

const MACHINE = {
  start: ["mylab", "job", "{run}", "{name}"],
  wait: ["mylab", "wait", "{run}", "{name}", "--timeout", "{timeoutS}"],
  exitPattern: "^job \\S+ exited (-?\\d+)$",
  lostPattern: "died without an exit code",
  fetch: ["mylab", "fetch", "{run}", "{path}", "{dest}"],
  kill: ["mylab", "kill", "{run}", "{name}"],
  log: "jobs/{name}/log.txt",
  vars: { run: "r1" },
};

function setup(over: Record<string, any> = {}) {
  const ws = tmp("cli-");
  const cfg = resolveConfig({ stateDir: path.join(ws, ".loom-distro"), gpuLocks: { lockOnly: ["win-a"] }, cli: { machines: { "win-a": MACHINE }, waitChunkS: 600, lockTimeoutMin: 1, ...over } }, { cwd: ws });
  return { ws, cfg };
}

type Handler = (args: string[], input?: string) => { code: number; stdout?: string; stderr?: string };
function fakeSpawn(handlers: Record<string, Handler>) {
  const calls: Array<{ args: string[]; input?: string }> = [];
  const spawn = async (cmd: string, args: string[], opts?: { input?: string }) => {
    calls.push({ args: [cmd, ...args], input: opts?.input });
    const h = handlers[args[0]];
    if (!h) return { code: 127, stdout: "", stderr: `no handler for ${args[0]}` };
    const r = h(args, opts?.input);
    return { stdout: "", stderr: "", ...r };
  };
  return { spawn, calls };
}

const req = (over: Record<string, any> = {}) => ({ box: "win-a", cmd: "python bench.py --out out/t1", tag: "t1 bench/look1", stage: "bench", who: "lane-a", results: ["out/t1/summary.json"], timeoutS: 3600, ...over });

test("a step runs as a detached job under the machine's GPU lock; the full log, results and phases come back", async () => {
  const { cfg } = setup();
  const pairs = Array.from({ length: 3 }, (_, i) => `LOOM_PAIR {"order":"${i % 2 ? "BA" : "AB"}","champion":{"m":1},"candidate":{"m":1.0${i + 1}}}`);
  const longLog = [`LOOM_PHASE serve 1765400000`, pairs[0], "x".repeat(20_000), pairs[1], pairs[2], "done"].join("\n");
  let waits = 0;
  let heldDuringJob = false;
  const { spawn, calls } = fakeSpawn({
    job: () => {
      heldDuringJob = gpuStatus(cfg.stateDir, "win-a").holders.some((h) => h.who === "lane-a" && h.timing);
      return { code: 0, stdout: "started job" };
    },
    wait: () => (++waits === 1 ? { code: 124, stdout: "still running" } : { code: 0, stdout: "tail line\njob t1-bench-look1 exited 0" }),
    fetch: (a) => {
      fs.writeFileSync(a[3], a[2].endsWith("log.txt") ? longLog : '{"ok":true}');
      return { code: 0 };
    },
  });
  const r = await cliTransport.run(cfg, req(), { spawn, sleep: async () => {} });
  assert.equal(r.rc, 0);
  assert.ok(heldDuringJob, "the GPU lock is held while the job runs");
  assert.equal(gpuStatus(cfg.stateDir, "win-a").holders.length, 0, "and released after");
  const start = calls.find((c) => c.args[1] === "job")!;
  assert.deepEqual(start.args, ["mylab", "job", "r1", "t1-bench-look1"]);
  assert.equal(start.input, "python bench.py --out out/t1", "the command goes on stdin, never through a shell");
  assert.equal(waits, 2, "a wait that times out is called again");
  assert.deepEqual(calls.filter((c) => c.args[1] === "wait")[0].args.slice(-2), ["--timeout", "600"]);
  assert.equal((r.tail.match(/^LOOM_PAIR /gm) ?? []).length, 3, "every pair line survives a log longer than the tail");
  assert.ok(r.tail.indexOf(pairs[0]) < r.tail.indexOf(pairs[2]), "in order");
  assert.ok(fs.existsSync(r.files["out/t1/summary.json"]) && fs.existsSync(r.files.log));
  for (const p of ["queued", "acquired", "started", "ended", "released", "serve"]) assert.ok(r.phases[p], `phase ${p}`);
  assert.equal(r.phases.serve, new Date(1765400000 * 1000).toISOString());
});

test("busy: a machine whose lock stays held past lockTimeoutMin is exit 7, and nothing is started", async () => {
  const { cfg } = setup({ lockTimeoutMin: 0 });
  const other = tryAcquire(cfg.stateDir, "win-a", { who: "other-lane", purpose: "bench", priority: "trial", timing: true });
  assert.ok(other.ok);
  const { spawn, calls } = fakeSpawn({});
  const r = await cliTransport.run(cfg, req(), { spawn, sleep: async () => {} });
  assert.equal(r.rc, 7);
  assert.match(r.tail, /win-a busy: .*held by other-lane/);
  assert.equal(calls.length, 0);
  assert.equal(gpuStatus(cfg.stateDir, "win-a").waiters.length, 0, "its place in the queue is given up");
  release(cfg.stateDir, "win-a", other.id);
});

test("an ssh drop while waiting is retried (the job runs on); three in a row are exit 255", async () => {
  const drop = { code: 1, stderr: "error: remote job-status gave no result (exit 255):\nssh: connect to host 192.0.2.1 port 22: Connection timed out" };
  for (const [drops, want] of [[2, 3], [3, 255]] as const) {
    const { cfg } = setup();
    let n = 0;
    const slept: number[] = [];
    const { spawn } = fakeSpawn({
      job: () => ({ code: 0 }),
      wait: () => (++n <= drops ? drop : { code: 3, stdout: "job t1-bench-look1 exited 3" }),
      fetch: (a) => (fs.writeFileSync(a[3], "log"), { code: 0 }),
    });
    const r = await cliTransport.run(cfg, req({ results: [] }), { spawn, sleep: async (ms) => void slept.push(ms) });
    assert.equal(r.rc, want, `${drops} drops`);
    assert.ok(slept.every((ms) => ms === 30_000) && slept.length === Math.min(drops, 2));
    assert.equal(gpuStatus(cfg.stateDir, "win-a").holders.length, 0);
  }
});

test("a job still running at the step's timeout is killed: exit 124", async () => {
  const { cfg } = setup({ waitChunkS: 300 });
  let t = 1_000_000;
  const { spawn, calls } = fakeSpawn({
    job: () => ({ code: 0 }),
    wait: (a) => {
      t += Number(a[a.length - 1]) * 1000;
      return { code: 124, stdout: "still running" };
    },
    kill: () => ({ code: 0 }),
  });
  const r = await cliTransport.run(cfg, req({ timeoutS: 700 }), { spawn, now: () => t, sleep: async () => {} });
  assert.equal(r.rc, 124);
  assert.deepEqual(calls.filter((c) => c.args[1] === "wait").map((c) => c.args.at(-1)), ["300", "300", "100"], "chunks never pass the step's timeout");
  assert.ok(calls.some((c) => c.args[1] === "kill"));
  assert.match(r.tail, /still running after 700 s; killed/);
});

test("the CLI's own failures map onto box-run codes: start unreachable 255, start refused 3, lost job 255, no config 3", async () => {
  const run = async (handlers: Record<string, Handler>, box = "win-a") => {
    const { cfg } = setup();
    const { spawn } = fakeSpawn(handlers);
    return cliTransport.run(cfg, req({ box }), { spawn, sleep: async () => {} });
  };
  assert.equal((await run({ job: () => ({ code: 255, stderr: "ssh: Could not resolve hostname" }) })).rc, 255);
  const refused = await run({ job: () => ({ code: 1, stderr: "error: lease expired" }) });
  assert.equal(refused.rc, 3);
  assert.match(refused.tail, /lease expired/);
  const lost = await run({ job: () => ({ code: 0 }), wait: () => ({ code: 1, stdout: "job t1 died without an exit code" }) });
  assert.equal(lost.rc, 255);
  assert.match(lost.tail, /vanished/);
  const none = await run({}, "nowhere");
  assert.equal(none.rc, 3);
  assert.match(none.tail, /no cli.machines\["nowhere"\]/);
});

test("a job's own failure is its exit code; results outside the run directory are refused with a note", async () => {
  const { cfg } = setup();
  const { spawn, calls } = fakeSpawn({
    job: () => ({ code: 0 }),
    wait: () => ({ code: 2, stdout: "Traceback ...\njob t1-bench-look1 exited 2" }),
    fetch: (a) => (fs.writeFileSync(a[3], "Traceback ...\nValueError"), { code: 0 }),
  });
  const r = await cliTransport.run(cfg, req({ results: ["C:\\abs\\summary.json", "out/t1/missing.json"] }), { spawn, sleep: async () => {} });
  assert.equal(r.rc, 2);
  assert.match(r.tail, /C:\\abs\\summary.json is not under the job's run directory/);
  assert.ok(!calls.some((c) => c.args.includes("C:\\abs\\summary.json")));
  assert.match(r.tail, /ValueError/);
});

test("without an exitPattern, wait's exit code is the job's; helpers fill argv and keep contract lines", async () => {
  const { cfg } = setup({ machines: { "win-a": { start: ["mylab", "job", "{name}"], wait: ["mylab", "wait", "{name}"] } } });
  const { spawn } = fakeSpawn({ job: () => ({ code: 0 }), wait: () => ({ code: 5, stdout: "LOOM_GATE {\"name\":\"g\",\"pass\":false}" }) });
  const r = await cliTransport.run(cfg, req({ results: [] }), { spawn, sleep: async () => {} });
  assert.equal(r.rc, 5);
  assert.match(r.tail, /LOOM_GATE/);
  assert.equal(jobName("t12 bench:look/1"), "t12-bench-look-1");
  assert.ok(jobName("x".repeat(100)).length <= 64);
  assert.deepEqual(fillArgv(["mylab", "{a}", "{unknown}"], { a: "1" }), ["mylab", "1", "{unknown}"]);
  assert.equal(tailWithContract("short"), "short");
  assert.equal(getTransport("cli"), cliTransport);
});
