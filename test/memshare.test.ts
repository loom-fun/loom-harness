// Sharing GPU memory with a local agent: wait for idle expiry, cold swap with
// warm-up, refusal with numbers, the request gate, and the trial lease.
// Memory, clock, processes and HTTP are all faked; no GPU, no sockets.
//
//   node --test test/memshare.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { type Runner, defaultRunner } from "../lib/exec.ts";
import { AgentGate } from "../lib/gate.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { Ledger } from "../lib/ledger.ts";
import { type Http, acquireGpu, readCommittedBytes } from "../lib/memshare.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const GiB = 2 ** 30;

/** A scripted machine: a clock the fake sleep advances, memory that changes at set times or on commands. */
function world(opts: { avail: number; freeAtS?: number; freedOnStop?: number; agentUp?: boolean; startFails?: boolean }) {
  const w = { clock: 0, avail: opts.avail, agentUp: opts.agentUp ?? true, log: [] as string[], posts: [] as any[], startedReady: 0 };
  const probe: Probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => w.avail };
  const sleep = async (ms: number) => {
    w.clock += ms / 1000;
    if (opts.freeAtS !== undefined && w.clock >= opts.freeAtS) w.avail = Math.max(w.avail, 60 * GiB);
  };
  const run: Runner = async (cmd, args, o) => {
    const line = [cmd, ...args].join(" ");
    if (/STOP_AGENT/.test(line)) {
      w.log.push("stop");
      w.agentUp = false;
      if (opts.freedOnStop !== undefined) w.avail = opts.freedOnStop;
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    if (/START_AGENT/.test(line)) {
      w.log.push("start");
      if (opts.startFails) return { code: 1, stdout: "", stderr: "port busy", timedOut: false };
      w.agentUp = true;
      return { code: 0, stdout: "", stderr: "", timedOut: false };
    }
    return defaultRunner(cmd, args, o);
  };
  const http: Http = async (url, init) => {
    if (url.endsWith("/v1/status")) {
      // ready on the second poll after a start
      if (w.agentUp) w.startedReady++;
      return { status: w.agentUp && w.startedReady >= 2 ? 200 : 503, text: async () => (w.agentUp && w.startedReady >= 2 ? '{"data":[{"loom":{"registration":"ready"}}]}' : "{}") };
    }
    w.log.push("warm");
    w.posts.push(JSON.parse(init!.body!));
    return { status: 200, text: async () => "{}" };
  };
  return { w, probe, sleep, run, http, now: () => w.clock * 1000 };
}

const localCfg = (extra: Record<string, unknown> = {}) =>
  resolveConfig({ workspace: tmp("ws-"), agent: { location: "local", port: 8079, stopCmd: "STOP_AGENT", startCmd: "START_AGENT", startTimeoutS: 60 }, memory: { headroomGiB: 16, waitTimeoutS: 30 }, ...extra }, { cwd: "/" });

test("a remote agent shares nothing", async () => {
  const x = world({ avail: 1 * GiB });
  const r = await acquireGpu({ cfg: resolveConfig({}, { cwd: "/" }), run: x.run, probe: x.probe, sleep: x.sleep, now: x.now }, 60 * GiB);
  assert.equal(r.ok && r.report.mode, "none");
});

test("when agent and test model fit together, it proceeds without waiting", async () => {
  const x = world({ avail: 90 * GiB });
  const r = await acquireGpu({ cfg: localCfg(), run: x.run, probe: x.probe, sleep: x.sleep, now: x.now }, 40 * GiB);
  assert.ok(r.ok && r.report.mode === "coexist");
  assert.equal(x.w.clock, 0);
});

test("it waits for the agent's weights to expire, and says how long it waited", async () => {
  const x = world({ avail: 30 * GiB, freeAtS: 20 });
  const r = await acquireGpu({ cfg: localCfg(), run: x.run, probe: x.probe, sleep: x.sleep, now: x.now }, 40 * GiB);
  assert.ok(r.ok && r.report.mode === "expired");
  assert.equal(r.report.waitedS, 20);
  assert.match(r.report.note, /waited 20s.*30\.0 -> 60\.0 GiB/);
  assert.deepEqual(x.w.log, [], "nothing was stopped");
});

test("with no stop command and memory that never frees, it refuses with the numbers and the fix", async () => {
  const x = world({ avail: 30 * GiB });
  const cfg = localCfg({ agent: { location: "local", port: 8079 } });
  const r = await acquireGpu({ cfg, run: x.run, probe: x.probe, sleep: x.sleep, now: x.now }, 40 * GiB);
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.reason, /needs 56\.0 GiB free.*only 30\.0 GiB/);
    assert.match(r.reason, /--parameter_idle_ms/);
    assert.match(r.reason, /Nothing was started/);
  }
  assert.deepEqual(x.w.log, []);
});

test("cold swap: stop the agent, then on release restart it, wait for ready, and replay the last request", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 80 * GiB });
  const payload = { model: "qwen", messages: [{ role: "user", content: "hi" }], stream: true, max_tokens: 4096 };
  const a = await acquireGpu({ cfg: localCfg(), run: x.run, probe: x.probe, sleep: x.sleep, now: x.now, http: x.http, lastPayload: () => payload }, 40 * GiB);
  assert.ok(a.ok && a.report.mode === "swapped");
  assert.deepEqual(x.w.log, ["stop"]);
  assert.equal(x.w.agentUp, false);
  if (!a.ok) return;
  const rep = await a.release();
  assert.deepEqual(x.w.log, ["stop", "start", "warm"]);
  assert.equal(x.w.agentUp, true);
  assert.equal(x.w.posts[0].max_tokens, 1);
  assert.equal(x.w.posts[0].stream, false);
  assert.deepEqual(x.w.posts[0].messages, payload.messages, "the same prefix is replayed");
  assert.match(rep.note, /restarted in .*warmed in/);
});

test("if stopping the agent does not free enough, the agent is brought back before refusing", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 35 * GiB });
  const r = await acquireGpu({ cfg: localCfg(), run: x.run, probe: x.probe, sleep: x.sleep, now: x.now, http: x.http }, 40 * GiB);
  assert.equal(r.ok, false);
  assert.deepEqual(x.w.log.slice(0, 2), ["stop", "start"]);
  assert.equal(x.w.agentUp, true);
});

test("warm-up can be disabled", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 80 * GiB });
  const cfg = localCfg({ agent: { location: "local", port: 8079, stopCmd: "STOP_AGENT", startCmd: "START_AGENT", warm: false, startTimeoutS: 60 } });
  const a = await acquireGpu({ cfg, run: x.run, probe: x.probe, sleep: x.sleep, now: x.now, http: x.http, lastPayload: () => ({ model: "m" }) }, 40 * GiB);
  if (a.ok) await a.release();
  assert.ok(!x.w.log.includes("warm"));
});

test("committed bytes are read from the package's llm_config.json", () => {
  const dir = tmp("pkg-");
  fs.writeFileSync(path.join(dir, "llm_config.json"), JSON.stringify({ serve: { args: ["--pool_backing=fixed"], committed_bytes: 61_000_000_000 } }));
  assert.equal(readCommittedBytes(dir), 61_000_000_000);
  assert.equal(readCommittedBytes(tmp("empty-")), undefined);
  assert.equal(readCommittedBytes(undefined), undefined);
});

test("the gate holds waiters until every holder releases", async () => {
  let t = 0;
  const g = new AgentGate(() => t);
  assert.deepEqual(await g.wait(), { heldMs: 0, timedOut: false });
  g.close("bench-a", "bench running");
  g.close("bench-b", "gates running");
  let done = false;
  const p = g.wait().then((r) => {
    done = true;
    return r;
  });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(done, false);
  g.open("bench-a");
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(done, false, "still held by bench-b");
  t = 5000;
  g.open("bench-b");
  assert.equal((await p).heldMs, 5000);
  assert.deepEqual(g.reasons(), []);
});

test("the gate gives up after maxMs and releases on abort", async () => {
  const g = new AgentGate();
  g.close("x", "r");
  assert.equal((await g.wait(undefined, 20)).timedOut, true);
  const ac = new AbortController();
  const p = g.wait(ac.signal);
  ac.abort();
  assert.equal((await p).timedOut, false);
});

/* ---- the trial takes a lease around its GPU stages and always gives it back ---- */

async function trialSetup(x: ReturnType<typeof world>, over: Record<string, string> = {}) {
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "k.py"), "v = 0\n");
  const cfg = resolveConfig(
    {
      workspace: ws,
      memory: { headroomGiB: 16, waitTimeoutS: 30, testNeedGiB: 40 },
      agent: { location: "local", port: 8079, stopCmd: "STOP_AGENT", startCmd: "START_AGENT", startTimeoutS: 60 },
      commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json', perf: "cat {pkg}/m.json", ...over },
    },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const deps = {
    cfg,
    run: x.run,
    ledger: new Ledger(cfg.ledgerPath),
    git,
    probe: x.probe,
    sleep: x.sleep,
    now: x.now,
    gpu: { acquire: (need: number | undefined) => acquireGpu({ cfg, run: x.run, probe: x.probe, sleep: x.sleep, now: x.now, http: x.http, lastPayload: () => ({ model: "m", messages: [] }) }, need) },
  };
  return { cfg, deps };
}

test("a trial swaps the agent out for its GPU stages and back in afterwards, and says so", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 90 * GiB });
  const { deps } = await trialSetup(x);
  const r = await loomTry(deps, { lever: "baseline" });
  assert.equal(r.status, "baseline");
  assert.deepEqual(x.w.log, ["stop", "start", "warm"]);
  assert.match(r.summary, /memory: stopped the agent server/);
});

test("a failing GPU stage still gives the agent its memory back", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 90 * GiB });
  const { deps } = await trialSetup(x, { perf: "echo boom >&2; exit 3" });
  const r = await loomTry(deps, { lever: "x" });
  assert.equal(r.status, "failed");
  assert.deepEqual(x.w.log.slice(0, 3), ["stop", "start", "warm"]);
  assert.equal(x.w.agentUp, true);
});

test("a build failure never touches the agent: the lease is taken only for GPU stages", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 90 * GiB });
  const { deps } = await trialSetup(x, { build: "exit 2" });
  const r = await loomTry(deps, { lever: "x" });
  assert.equal(r.status, "failed");
  assert.deepEqual(x.w.log, []);
});

test("not enough memory and no way to make room: refused before any GPU stage, build kept", async () => {
  const x = world({ avail: 30 * GiB });
  const { deps, cfg } = await trialSetup(x);
  const r = await loomTry({ ...deps, cfg: { ...cfg, agent: { ...cfg.agent, stopCmd: undefined, startCmd: undefined } }, gpu: { acquire: (n: number | undefined) => acquireGpu({ cfg: { ...cfg, agent: { ...cfg.agent, stopCmd: undefined, startCmd: undefined } }, run: x.run, probe: x.probe, sleep: x.sleep, now: x.now }, n) } }, { lever: "x" });
  assert.equal(r.status, "refused");
  assert.match(r.summary, /Not measured.*--parameter_idle_ms.*build is kept/s);
});

test("if the agent cannot be restored, the verdict is still returned with a loud warning", async () => {
  const x = world({ avail: 30 * GiB, freedOnStop: 90 * GiB, startFails: true });
  const { deps } = await trialSetup(x);
  const r = await loomTry(deps, { lever: "baseline" });
  assert.equal(r.status, "baseline", "the measurement is not lost");
  assert.match(r.summary, /WARNING: the agent server could not be restored.*agent\.startCmd/);
});
