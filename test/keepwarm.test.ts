// ETA-bounded keep-warm (redesign F4.5; lib/keepwarm.ts, extensions/keepwarm.ts): pi's own cache warmer asks before
// each refresh; the harness says warm while the worker waits idle for a trial or job that ends soon, stop otherwise,
// and stops for the session after too many misses. Off by default. A fake pi; no model calls.
//
//   node --test test/keepwarm.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import keepwarm from "../extensions/keepwarm.ts";
import type { JobStatus } from "../lib/jobs.ts";
import { decideWarm, waitEtaMin, warmStats } from "../lib/keepwarm.ts";
import { Ledger } from "../lib/ledger.ts";
import { recordLoaded } from "../lib/version.ts";
import { tmp } from "./helpers.ts";

const NOW = Date.parse("2026-11-25T06:00:00Z");
const C = { enabled: true, maxWaitMin: 10, maxWarms: 3, maxMissPct: 20, minWarms: 5 };

function runningTrial(stateDir: string, minAgo: number, name = "t44") {
  fs.mkdirSync(path.join(stateDir, "running"), { recursive: true });
  const f = path.join(stateDir, "running", `${name}.json`);
  fs.writeFileSync(f, "{}");
  const t = new Date(Date.now() - minAgo * 60_000);
  fs.utimesSync(f, t, t);
}

test("waitEtaMin: the first awaited end; nothing awaited is undefined; no estimate is Infinity", () => {
  const sd = tmp("sd-");
  const jd = tmp("jobs-");
  assert.equal(waitEtaMin(sd, 12, jd, []), undefined);
  runningTrial(sd, 5);
  assert.equal(Math.round(waitEtaMin(sd, 12, jd, [])!), 7, "a 12-min trial running for 5 min");
  assert.equal(waitEtaMin(sd, undefined, jd, []), Infinity, "no typical trial time yet");
  // A job: the median of earlier jobs with the same stem, minus its time so far.
  fs.writeFileSync(path.join(jd, "prof-1.exit"), "0");
  const done = { name: "prof-1", state: "done", seconds: 0, startedAt: new Date(Date.now() - 4 * 60_000).toISOString() } as unknown as JobStatus;
  const live = { name: "prof-2", state: "running", seconds: 60, startedAt: new Date().toISOString() } as unknown as JobStatus;
  assert.equal(Math.round(waitEtaMin(tmp("sd-"), 12, jd, [done, live])!), 3);
  assert.equal(Math.round(waitEtaMin(sd, 12, jd, [done, live])!), 3, "the job ends before the trial");
  assert.equal(waitEtaMin(tmp("sd-"), 12, jd, [{ ...live, name: "new-1" } as JobStatus]), Infinity, "a job never run before");
});

test("warmStats counts pi's cache_warm usage entries and those that missed; decideWarm's rules in order", () => {
  const warm = (cacheRead: number, input: number) => ({ type: "usage", kind: "cache_warm", usage: { input, cacheRead, cacheWrite: 0 } });
  assert.deepEqual(warmStats([warm(146000, 300), warm(0, 146300), { type: "message" }, { type: "usage", kind: "other" }]), { warms: 2, misses: 1 });
  const s = { pending: false, etaMin: 6, warmsThisWait: 0, warms: 0, misses: 0 };
  assert.deepEqual(decideWarm(C, s), { action: "warm", why: "the wait ends in ~6 min" });
  assert.match(decideWarm(C, { ...s, etaMin: 25 }).why, /ends in ~25 min, over 10: a miss is cheaper/);
  assert.match(decideWarm(C, { ...s, etaMin: undefined }).why, /not waiting/);
  assert.match(decideWarm(C, { ...s, etaMin: Infinity }).why, /no estimate/);
  assert.match(decideWarm(C, { ...s, pending: true }).why, /about to start/);
  assert.match(decideWarm(C, { ...s, warmsThisWait: 3 }).why, /3 refreshes for this wait/);
  assert.equal(decideWarm(C, { ...s, warms: 4, misses: 4 }).action, "warm", "too few refreshes to judge");
  assert.match(decideWarm(C, { ...s, warms: 5, misses: 2 }).why, /2 of 5 refreshes missed the cache \(over 20%\): keep-warm is off for this session/);
});

function session(keepWarm?: Record<string, unknown>) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...(keepWarm ? { keepWarm } : {}) }));
  const handlers: Record<string, Function[]> = {};
  keepwarm({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f) } as any);
  const branch: unknown[] = [];
  const ctx = { cwd: ws, idle: true, pending: false, isIdle: () => ctx.idle, hasPendingMessages: () => ctx.pending, sessionManager: { getBranch: () => branch } };
  const fire = async (e: string, ev: any = {}) => {
    let r: any;
    for (const f of handlers[e] ?? []) r = (await f(ev, ctx)) ?? r;
    return r;
  };
  const decide = () => fire("cache_warming_decision", { type: "cache_warming_decision", action: "stop", warmCost: 0.028, missCost: 0.41, continuationProbability: 0.15 });
  const stateDir = path.join(ws, ".loom-distro");
  new Ledger(path.join(stateDir, "experiments.jsonl")).append({ kind: "variant", label: "t43", stages: [{ name: "perf", ok: true, seconds: 720 }] } as any);
  // This process is the worker's session (as the supervisor records it at session start).
  recordLoaded(stateDir, "session");
  return { ws, ctx, fire, decide, branch, stateDir };
}

test("keep-warm: warm while idle and a trial ends within maxWaitMin, up to maxWarms per wait; pi decides while the worker runs; off by default", async () => {
  const off = session();
  await off.fire("session_start");
  runningTrial(off.stateDir, 5);
  assert.equal(await off.decide(), undefined, "off: pi's own decision stands");

  const s = session({ enabled: true, maxWarms: 2, maxWaitMin: 10 });
  await s.fire("session_start");
  assert.deepEqual(await s.decide(), { action: "stop" }, "idle but waiting on nothing");
  runningTrial(s.stateDir, 5);
  assert.deepEqual(await s.decide(), { action: "warm" }, "a 12-min trial 5 min in: ~7 min left");
  assert.deepEqual(await s.decide(), { action: "warm" });
  assert.deepEqual(await s.decide(), { action: "stop" }, "maxWarms for this wait");
  await s.fire("agent_start");
  s.ctx.idle = false;
  assert.equal(await s.decide(), undefined, "while the worker runs, pi decides");
  s.ctx.idle = true;
  assert.deepEqual(await s.decide(), { action: "warm" }, "a new wait counts afresh");
  for (let i = 0; i < 5; i++) s.branch.push({ type: "usage", kind: "cache_warm", usage: { input: 146000, cacheRead: 0 } });
  await s.fire("agent_start");
  assert.deepEqual(await s.decide(), { action: "stop" }, "5 of 5 refreshes missed: off for the session");
});

test("keep-warm stays out of helper processes", async () => {
  process.env.PI_SUBAGENT_DEPTH = "1";
  try {
    const handlers: Record<string, Function[]> = {};
    keepwarm({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f) } as any);
    assert.deepEqual(Object.keys(handlers), []);
  } finally {
    delete process.env.PI_SUBAGENT_DEPTH;
  }
});

test("keep-warm answers only in the worker's own session: another session in the workspace keeps pi's decision", async () => {
  const s = session({ enabled: true, maxWaitMin: 10 });
  await s.fire("session_start");
  runningTrial(s.stateDir, 5);
  assert.deepEqual(await s.decide(), { action: "warm" });
  recordLoaded(s.stateDir, "session", "v", new Date(), process.pid + 1);
  assert.equal(await s.decide(), undefined, "another process is the session");
});

test("keep-warm diagnostics: a question while the worker runs and a warm request's response status are traced", async () => {
  const { setTrace } = await import("../lib/shared.ts");
  const seen: Array<[string, any]> = [];
  setTrace({ emit: (t: string, f: any) => seen.push([t, f]) } as any);
  try {
    const s = session({ enabled: true });
    await s.fire("session_start");
    s.ctx.idle = false;
    assert.equal(await s.decide(), undefined);
    await s.fire("before_provider_request", { payload: { model: "m", input: [], max_output_tokens: 16 } });
    await s.fire("after_provider_response", { status: 400, headers: {} });
    await s.fire("before_provider_request", { payload: { model: "m", input: [], max_output_tokens: 32000 } });
    await s.fire("after_provider_response", { status: 200, headers: {} });
    assert.deepEqual(seen.map(([t, f]) => [t, f.phase, f.piAction ?? f.status]), [["keepwarm", "asked-running", "stop"], ["keepwarm", "warm-response", 400]]);
  } finally {
    setTrace(undefined);
  }
});

test("a warm request (pi's 1-token cap) is sent with the tested 64-token cap; real requests are untouched", async () => {
  const s = session({ enabled: true });
  await s.fire("session_start");
  const warm = await s.fire("before_provider_request", { payload: { model: "model-x", messages: [{ role: "user", content: "x" }], reasoning_effort: "xhigh", max_completion_tokens: 1 } });
  assert.deepEqual(warm, { model: "model-x", messages: [{ role: "user", content: "x" }], reasoning_effort: "xhigh", max_completion_tokens: 64 });
  assert.equal(await s.fire("before_provider_request", { payload: { model: "m", input: [], max_output_tokens: 32000 } }), undefined);
  const off = session();
  await off.fire("session_start");
  assert.equal(await off.fire("before_provider_request", { payload: { model: "m", messages: [], max_completion_tokens: 1 } }), undefined, "keepWarm off: pi's request as is");
});

test("keep-warm: a model without a promptCache lifetime for the retention in effect is reported once (pi's warmer cannot start)", async () => {
  const { setTrace } = await import("../lib/shared.ts");
  const seen: Array<[string, any]> = [];
  setTrace({ emit: (t: string, f: any) => seen.push([t, f]) } as any);
  const prev = process.env.PI_CACHE_RETENTION;
  try {
    process.env.PI_CACHE_RETENTION = "long";
    const s = session({ enabled: true });
    await s.fire("session_start");
    (s.ctx as any).model = { provider: "gw", id: "model-x", promptCache: { short: 50 } };
    await s.fire("agent_start");
    await s.fire("agent_start");
    const inert = seen.filter(([t, f]) => t === "keepwarm" && f.phase === "inactive");
    assert.equal(inert.length, 1, "once per session");
    assert.match(inert[0][1].why, /model-x declares no promptCache\.long lifetime .*PI_CACHE_RETENTION=long/);
    const events = fs.readFileSync(path.join(s.stateDir, "events.jsonl"), "utf-8");
    assert.match(events, /"type":"stalled","text":"keep-warm is inert: gw\/model-x declares no promptCache\.long/);

    seen.length = 0;
    const ok = session({ enabled: true });
    await ok.fire("session_start");
    (ok.ctx as any).model = { provider: "gw", id: "model-x", promptCache: { short: 50, long: 50 } };
    await ok.fire("agent_start");
    assert.equal(seen.filter(([t, f]) => t === "keepwarm" && f.phase === "inactive").length, 0, "a declared lifetime: nothing to report");

    delete process.env.PI_CACHE_RETENTION;
    const short = session({ enabled: true });
    await short.fire("session_start");
    (short.ctx as any).model = { provider: "gw", id: "model-x", promptCache: { short: 50 } };
    await short.fire("agent_start");
    assert.equal(seen.filter(([t, f]) => t === "keepwarm" && f.phase === "inactive").length, 0, "short retention: short lifetime used");
  } finally {
    if (prev === undefined) delete process.env.PI_CACHE_RETENTION;
    else process.env.PI_CACHE_RETENTION = prev;
    setTrace(undefined);
  }
});

test("keep-warm: while the worker runs, at most maxRunningWarms of pi's warms per stretch; a real request starts a new stretch", async () => {
  const s = session({ enabled: true, maxRunningWarms: 3 });
  await s.fire("session_start");
  s.ctx.idle = false;
  const piWarm = () => s.fire("cache_warming_decision", { type: "cache_warming_decision", action: "warm", warmCost: 0.05, missCost: 0.87, continuationProbability: 1 });
  // A 45-min tool call: pi would warm every ~40 s; the first three stand, then pi's warmer is stopped.
  assert.deepEqual([await piWarm(), await piWarm(), await piWarm(), await piWarm()], [undefined, undefined, undefined, { action: "stop" }]);
  // The tool returns and the worker makes a real request: a new stretch.
  await s.fire("before_provider_request", { payload: { model: "m", messages: [], max_completion_tokens: 32000 } });
  assert.equal(await piWarm(), undefined);
  // pi's warm requests themselves (capped output) do not start a new stretch.
  await s.fire("before_provider_request", { payload: { model: "m", messages: [], max_completion_tokens: 1 } });
  assert.equal(await piWarm(), undefined);
  assert.equal(await piWarm(), undefined);
  assert.deepEqual(await piWarm(), { action: "stop" });
});

test("keep-warm defaults follow the gateway's warm economics: short waits only", async () => {
  const { resolveConfig } = await import("../lib/config.ts");
  const k = resolveConfig({}, { cwd: "/" }).keepWarm;
  assert.deepEqual([k.enabled, k.maxWaitMin, k.maxWarms, k.maxRunningWarms], [false, 3, 3, 3]);
});
