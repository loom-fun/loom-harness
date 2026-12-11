// One lock per GPU (lib/gpulock.ts, redesign F8): priority then first come, timing holders exclusive, optional sharing
// for non-timing work, dead holders cleared, a log of every acquire and release, and the loom-pi gpu CLI.
//
//   node --test test/gpulock.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { acquire, formatGpuLocks, gpuStatus, release, tryAcquire } from "../lib/gpulock.ts";
import { loadConfig } from "../lib/config.ts";
import { fleetConfigRaw, tmp } from "./helpers.ts";

const req = (who: string, priority: "release" | "trial" | "quality" | "replay" | "other" = "other", timing = false) => ({ who, purpose: `${who} work`, priority, timing });
const logOf = (sd: string) => fs.readFileSync(path.join(sd, "gpu-locks.log"), "utf-8").trim().split("\n").map((l) => JSON.parse(l));
const deadPid = () => spawnSync(process.execPath, ["-e", "0"]).pid!;

test("first come takes a free GPU; others queue by priority, then first come; release passes it on", () => {
  const sd = tmp("gl-");
  const a = tryAcquire(sd, "local", req("neon-job"));
  assert.ok(a.ok);
  const b = tryAcquire(sd, "local", req("fable", "other"));
  assert.ok(!b.ok && /held by neon-job \(other: neon-job work\)/.test(b.why));
  const c = tryAcquire(sd, "local", req("runner", "trial", true));
  assert.ok(!c.ok);
  assert.deepEqual(gpuStatus(sd, "local").waiters.map((w) => w.who), ["runner", "fable"], "a trial goes ahead of earlier other work");
  release(sd, "local", a.id);
  const b2 = tryAcquire(sd, "local", req("fable"), { id: b.id });
  assert.ok(!b2.ok && b2.position === 1 && /queued behind runner \(trial/.test(b2.why));
  assert.ok(tryAcquire(sd, "local", req("runner", "trial", true), { id: c.id }).ok);
  assert.deepEqual(gpuStatus(sd, "local").holders.map((h) => h.who), ["runner"]);
  assert.deepEqual(logOf(sd).map((l) => [l.event, l.who]), [["acquire", "neon-job"], ["release", "neon-job"], ["acquire", "runner"]]);
  assert.equal(typeof logOf(sd)[1].heldS, "number");
});

test("GPU lock grants strictly by priority (release > trial > other) on both local and rig3, even when other arrived earlier or aged", () => {
  for (const gpu of ["local", "rig3"]) {
    const sd = tmp(`gl-pri-${gpu}-`);
    const holder = tryAcquire(sd, gpu, req("active-holder", "other", true));
    assert.ok(holder.ok);

    // Earlier 'other' and 'trial' waiters arrive first
    const wOther = tryAcquire(sd, gpu, req("neon-other", "other"));
    const wTrial = tryAcquire(sd, gpu, req("direct-trial", "trial", true));
    // Age the 'other' waiter back by 45 min (> DEFAULT_MAX_WAIT_MIN=20)
    const wOtherPath = path.join(sd, "gpu", gpu, "waiters", `${wOther.id}.json`);
    const wOtherRec = JSON.parse(fs.readFileSync(wOtherPath, "utf-8"));
    wOtherRec.since = new Date(Date.now() - 45 * 60_000).toISOString();
    fs.writeFileSync(wOtherPath, JSON.stringify(wOtherRec));

    // Later 'release' waiter arrives last — MUST still jump to position 0 (release > trial > other)!
    const wRel = tryAcquire(sd, gpu, req("s10-release", "release"));
    assert.ok(!wOther.ok && !wTrial.ok && !wRel.ok);
    const ordered = gpuStatus(sd, gpu).waiters.map((w) => w.who);
    assert.equal(ordered[0], "s10-release", `${gpu}: release MUST go ahead of both trial and aged other`);

    // On holder release, ONLY 'release' can acquire; 'other' and 'trial' are refused!
    release(sd, gpu, holder.id);
    assert.equal(tryAcquire(sd, gpu, req("neon-other", "other"), { id: wOther.id }).ok, false);
    assert.equal(tryAcquire(sd, gpu, req("direct-trial", "trial", true), { id: wTrial.id }).ok, false);
    const gotRel = tryAcquire(sd, gpu, req("s10-release", "release"), { id: wRel.id });
    assert.equal(gotRel.ok, true, `${gpu}: release MUST acquire first`);

    // Next (non-aged): trial > other
    release(sd, gpu, gotRel.id);
    const wOtherFresh = tryAcquire(sd, gpu, req("fresh-other", "other"));
    // Remove aged neon-other so we check trial > fresh-other cleanly
    release(sd, gpu, wOther.id);
    assert.equal(tryAcquire(sd, gpu, req("fresh-other", "other"), { id: wOtherFresh.id }).ok, false);
    assert.equal(tryAcquire(sd, gpu, req("direct-trial", "trial", true), { id: wTrial.id }).ok, true);
  }
});

test("no cross-lane alternation: one lane's consecutive trials run back-to-back by strict priority release > trial > other", () => {
  const sd = tmp("gl-one-lane-");
  const i1 = tryAcquire(sd, "rig3", req("rig3-confirm-1", "trial", true));
  assert.ok(i1.ok); release(sd, "rig3", i1.id);
  const i2 = tryAcquire(sd, "rig3", req("rig3-direct-2", "trial", true));
  assert.ok(i2.ok);
  const wInk3 = tryAcquire(sd, "rig3", req("rig3-confirm-3", "trial", true));
  const wOther = tryAcquire(sd, "rig3", req("beta-straggler", "other", true));
  const wRel = tryAcquire(sd, "rig3", req("a2r5-card-release", "release", true));
  assert.ok(!wInk3.ok && !wOther.ok && !wRel.ok);
  // Strict priority order with zero cross-lane alternation: release -> trial (3rd consecutive of one lane!) -> other
  assert.deepEqual(gpuStatus(sd, "rig3").waiters.map((w) => w.who), ["a2r5-card-release", "rig3-confirm-3", "beta-straggler"]);
  release(sd, "rig3", wRel.id);
  release(sd, "rig3", wInk3.id);
  release(sd, "rig3", wOther.id);
  release(sd, "rig3", i2.id);
});

test("gpuLocks.refuse: a GPU refuses the work its rule names (full big-model serving on local) but allows what the rule allows; other workspaces and GPUs are untouched", () => {
  const sd = tmp("gl-refuse-");
  fs.writeFileSync(path.join(sd, "loom-distro.json"), JSON.stringify({ ...fleetConfigRaw(sd), stateDir: sd }));
  loadConfig(sd);
  assert.throws(
    () => tryAcquire(sd, "local", { who: "beta-coord", purpose: "big-model loom-serve gates full", priority: "trial", timing: true, pid: process.pid }),
    /GPU_REFUSED: local: the local GPU's host cannot hold the full big model/,
  );
  assert.throws(
    () => tryAcquire(sd, "local", { who: "beta-coord", purpose: "big-model perf_decode e2e", priority: "trial", timing: true, pid: process.pid }),
    /GPU_REFUSED/,
  );
  const okSmall = tryAcquire(sd, "local", { who: "beta-coord", purpose: "big-model loom-test synthetic sliced kernel microbench", priority: "trial", timing: false, pid: process.pid });
  assert.equal(okSmall.ok, true);
  release(sd, "local", okSmall.id);
  const onBox = tryAcquire(sd, "rig3", { who: "beta-coord", purpose: "big-model loom-serve gates full", priority: "trial", timing: true, pid: process.pid });
  assert.equal(onBox.ok, true, "the rule names local only");
  release(sd, "rig3", onBox.id);
  const other = tmp("gl-norule-");
  const free = tryAcquire(other, "local", { who: "beta-coord", purpose: "big-model loom-serve gates full", priority: "trial", timing: true, pid: process.pid });
  assert.equal(free.ok, true, "a workspace without gpuLocks.refuse refuses nothing");
  release(other, "local", free.id);
});

test("timing holders are exclusive; non-timing work shares only when allowed", () => {
  const sd = tmp("gl-");
  assert.ok(tryAcquire(sd, "rig2", req("replay-a", "replay")).ok);
  assert.ok(!tryAcquire(sd, "rig2", req("replay-b", "replay")).ok, "exclusive by default");
  const sd2 = tmp("gl-");
  assert.ok(tryAcquire(sd2, "rig2", req("replay-a", "replay"), { share: true }).ok);
  assert.ok(tryAcquire(sd2, "rig2", req("replay-b", "replay"), { share: true }).ok, "two non-timing jobs share");
  assert.ok(!tryAcquire(sd2, "rig2", req("perf", "trial", true), { share: true }).ok, "a timing run waits for the GPU to be free");
  assert.ok(!tryAcquire(sd2, "rig2", req("replay-c", "replay"), { share: true }).ok, "nor does later work jump the queued timing run");
});

test("a dead holder is cleared (and logged); a waiter that times out leaves the queue", async () => {
  const sd = tmp("gl-");
  assert.ok(tryAcquire(sd, "local", { ...req("crashed"), pid: deadPid() }).ok);
  const r = tryAcquire(sd, "local", req("next"));
  assert.ok(r.ok, "the dead holder's lock does not block");
  assert.ok(logOf(sd).some((l) => l.event === "clear" && l.who === "crashed" && /died/.test(l.why)));
  const waited: string[] = [];
  await assert.rejects(acquire(sd, "local", req("late"), { sleep: async () => {}, pollMs: 0, timeoutMs: 0, onWait: (w) => waited.push(w) }), /gpu local: not acquired after 0 s: held by next/);
  assert.equal(waited.length, 1);
  assert.deepEqual(gpuStatus(sd, "local").waiters, [], "gave up its place");
  const held = await acquire(sd, "local", req("after"), { sleep: async () => void release(sd, "local", r.id), pollMs: 0 });
  assert.deepEqual(gpuStatus(sd, "local").holders.map((h) => h.who), ["after"]);
  assert.ok(held.release());
  assert.match(formatGpuLocks(sd, ["local", "rig2"]).join("\n"), /^ {2}local: free\n {2}rig2: free$/);
});

test("loom-pi gpu: run holds the lock for the command and passes its exit code; lock, unlock, status; unknown GPUs refused", () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", boxes: [{ name: "rig2", host: "h" }] }));
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "gpu", ...a], { cwd: ws, encoding: "utf-8" });
  const holders = path.join(ws, ".loom-distro", "gpu", "rig2", "holders");
  const r = cli("run", "rig2", "--purpose", "p01 replay", "--priority", "replay", "--", `ls ${holders} | wc -l; exit 3`);
  assert.equal(r.status, 3, r.stderr);
  assert.equal(r.stdout.trim(), "1", "held while the command ran");
  assert.equal(fs.readdirSync(holders).length, 0, "released after");
  const sleeper = spawnSync("sh", ["-c", "sleep 30 >/dev/null 2>&1 & echo $!"], { encoding: "utf-8" }).stdout.trim();
  try {
    const l = cli("lock", "local", "--purpose", "fable q36 diag", "--pid", sleeper, "--who", "fable", "--eta", "20");
    assert.equal(l.status, 0, l.stderr);
    const id = l.stdout.trim();
    const busy = cli("lock", "local", "--purpose", "devtest card");
    assert.equal(busy.status, 2);
    assert.match(busy.stderr, /not acquired after 0 s: held by fable \(other: fable q36 diag\) since .* UTC, ETA 20 min/);
    assert.match(cli("status").stdout, /local: held by fable \(other: fable q36 diag; 0 min, ETA 20 min\)\n {2}rig2: free/);
    assert.match(cli("unlock", "local", id).stdout, /released/);
    assert.match(cli("status", "local").stdout, /local: free/);
  } finally {
    process.kill(Number(sleeper));
  }
  assert.match(cli("lock", "rig15", "--purpose", "x").stderr, /unknown GPU rig15: use one of local, rig2/);
  assert.match(cli("lock", "local").stderr, /--purpose is required/);
});

test("aging: a waiter past maxWaitMin goes ahead of new trial requests (the runner yields between trials); younger ones do not; 0 is off", () => {
  const age = (st: string, id: string, min: number) => {
    const f = path.join(st, "gpu", "rig2", "waiters", `${id}.json`);
    const w = JSON.parse(fs.readFileSync(f, "utf-8"));
    fs.writeFileSync(f, JSON.stringify({ ...w, since: new Date(Date.now() - min * 60_000).toISOString() }));
  };
  // Like the card timing block on rig2: queued behind the trial runner, which takes trials back to back.
  const scenario = (waitedMin: number, maxWaitMin?: number) => {
    const st = tmp("st-");
    const runner = tryAcquire(st, "rig2", req("runner-rig2", "trial", true));
    assert.ok(runner.ok);
    const card = tryAcquire(st, "rig2", req("card", "quality", true), { maxWaitMin });
    assert.equal(card.ok, false);
    age(st, card.id, waitedMin);
    release(st, "rig2", runner.id); // the trial ended; the runner asks again for the next one
    const next = tryAcquire(st, "rig2", req("runner-rig2", "trial", true), { maxWaitMin });
    const turn = tryAcquire(st, "rig2", req("card", "quality", true), { id: card.id, maxWaitMin });
    return { next, turn };
  };
  const old = scenario(25);
  assert.equal(old.next.ok, false, "the runner's next trial waits");
  assert.match((old.next as any).why, /queued behind card \(quality: card work\), waiting since \d\d:\d\d UTC: it goes first/);
  assert.equal(old.turn.ok, true, "the long waiter gets the GPU");
  const young = scenario(5);
  assert.equal(young.next.ok, true, "under maxWaitMin: trial priority as before");
  assert.equal(young.turn.ok, false);
  const off = scenario(25, 0);
  assert.equal(off.next.ok, true, "maxWaitMin 0: no aging");
  // Two aged waiters: the older first, whatever their priority.
  const st = tmp("st-");
  const h = tryAcquire(st, "rig2", req("runner", "trial", true));
  const a = tryAcquire(st, "rig2", req("replay", "replay", true));
  const b = tryAcquire(st, "rig2", req("quality", "quality", true));
  age(st, a.id, 40);
  age(st, b.id, 30);
  assert.deepEqual(gpuStatus(st, "rig2").waiters.map((w) => w.who), ["replay", "quality"]);
  release(st, "rig2", h.id);
});

test("a held lock is inherited by the holder's children (LOOM_GPU_LOCK_HELD): a nested request does not wait behind its parent", async () => {
  const { inheritedLock } = await import("../lib/gpulock.ts");
  const sd = tmp("lock-");
  const outer = await acquire(sd, "local", { who: "finish", purpose: "finish t97", priority: "release", timing: true }, { pollMs: 10 });
  assert.match(process.env.LOOM_GPU_LOCK_HELD ?? "", new RegExp(`^local=${outer.id}$`));
  const inner = await acquire(sd, "local", { who: "loom_finish", purpose: "gates-full", priority: "quality", timing: true }, { pollMs: 10, timeoutMs: 500 });
  assert.equal(inner.id, outer.id, "the parent's lock, no new holder");
  assert.equal(gpuStatus(sd, "local").holders.length, 1);
  inner.release();
  assert.equal(gpuStatus(sd, "local").holders.length, 1, "the child's release does not free the parent's lock");
  // Another process (no inherited lock) still waits.
  assert.equal(inheritedLock(sd, "local", {}), undefined);
  assert.equal(tryAcquire(sd, "local", { who: "other", purpose: "x", priority: "trial", timing: true, pid: process.pid }).ok, false);
  outer.release();
  assert.equal(process.env.LOOM_GPU_LOCK_HELD, undefined);
  assert.equal(inheritedLock(sd, "local", { LOOM_GPU_LOCK_HELD: `local=${outer.id}` }), undefined, "a released lock is not inherited");
});

test("loom-pi gpu run inside loom-pi gpu run on the same GPU completes (the 01:45 finish deadlock)", () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ gpuLocks: { enabled: true } }));
  const launch = new URL("../scripts/launch.mjs", import.meta.url).pathname;
  const inner = `node --disable-warning=ExperimentalWarning ${launch} gpu run local --purpose inner --priority quality -- echo inner-ran`;
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", launch, "gpu", "run", "local", "--purpose", "outer", "--priority", "other", "--", "sh", "-c", inner], { cwd: ws, encoding: "utf-8", timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /inner-ran/);
});

test("gpuShare: among waiters of the same priority the longer weighted wait goes first; equal weights stay first come, first served", async () => {
  const sd = tmp("share-");
  assert.ok(tryAcquire(sd, "local", { who: "holder", purpose: "t1", priority: "trial", timing: true, pid: process.pid }).ok);
  const a = tryAcquire(sd, "local", { who: "runner", purpose: "alpha trial", priority: "trial", timing: true, pid: process.pid, ws: "alpha" });
  await new Promise((r) => setTimeout(r, 30));
  const b = tryAcquire(sd, "local", { who: "runner", purpose: "beta trial", priority: "trial", timing: true, pid: process.pid, ws: "beta", weight: 5 });
  // 20 ms later: alpha waited 50 ms (x1), beta 20 ms (x5 = 100).
  await new Promise((r) => setTimeout(r, 20));
  const q = gpuStatus(sd, "local").waiters.map((w) => w.ws);
  assert.deepEqual(q, ["beta", "alpha"], "weight 5 overtakes a slightly earlier waiter of weight 1");
  void a;
  void b;
  assert.match(formatGpuLocks(sd, ["local"]).join("\n"), /queue: \[beta\] runner .*\[alpha\] runner/);
});

test("agedWaiter: a waiter past maxWaitMin is found (a runner holding the GPU across trials must yield to it); younger ones, itself and off (0) are not", async () => {
  const { agedWaiter, tryAcquire: take } = await import("../lib/gpulock.ts");
  const sd = tmp("sd-");
  const runner = take(sd, "rig3", { who: "runner-rig3", purpose: "trials", priority: "trial", timing: true });
  assert.ok(runner.ok);
  const w = take(sd, "rig3", { who: "auto-main", purpose: "main checks of t27", priority: "release", timing: true });
  assert.equal(w.ok, false);
  const now = Date.now();
  assert.equal(agedWaiter(sd, "rig3", 20, now), undefined, "waiting 0 min");
  assert.equal(agedWaiter(sd, "rig3", 20, now + 21 * 60_000)?.who, "auto-main", "waiting 21 min of 20");
  assert.equal(agedWaiter(sd, "rig3", 20, now + 21 * 60_000, w.id), undefined, "not itself");
  assert.equal(agedWaiter(sd, "rig3", 0, now + 99 * 60_000), undefined, "aging off");
});

test("devices: igpu and r9700 work run side by side; a whole-box request waits for both and is not overtaken by later device work", () => {
  const sd = tmp("dev-");
  const ig = tryAcquire(sd, "dualrig:igpu", req("kernels", "trial", true));
  const r9 = tryAcquire(sd, "dualrig", { ...req("native", "trial", true), devices: ["r9700"] });
  assert.ok(ig.ok && r9.ok, "different devices: both held");
  const ig2 = tryAcquire(sd, "dualrig:igpu", req("system", "trial", true));
  assert.ok(!ig2.ok && /held by @igpu kernels/.test(ig2.why), "the same device: queued");
  // Arrived a second earlier than the whole-box request below (not the same millisecond).
  const wf = path.join(sd, "gpu", "dualrig", "waiters", `${ig2.id}.json`);
  fs.writeFileSync(wf, JSON.stringify({ ...JSON.parse(fs.readFileSync(wf, "utf-8")), since: new Date(Date.now() - 1000).toISOString() }));
  const whole = tryAcquire(sd, "dualrig", req("runner", "trial", true));
  assert.ok(!whole.ok);
  const wf2 = path.join(sd, "gpu", "dualrig", "waiters", `${whole.id}.json`);
  fs.writeFileSync(wf2, JSON.stringify({ ...JSON.parse(fs.readFileSync(wf2, "utf-8")), since: new Date(Date.now() - 500).toISOString() }));
  release(sd, "dualrig:igpu", ig.id);
  // The whole-box request queued after system's igpu request: system goes first on igpu.
  assert.ok(tryAcquire(sd, "dualrig:igpu", req("system", "trial", true), { id: ig2.id }).ok);
  release(sd, "dualrig", r9.id);
  // r9700 is free, but the whole-box waiter is ahead of later r9700 work: no overtaking.
  const late = tryAcquire(sd, "dualrig:r9700", req("late", "trial", true));
  assert.ok(!late.ok && /queued behind runner/.test(late.why), late.ok ? "" : late.why);
  assert.ok(!tryAcquire(sd, "dualrig", req("runner", "trial", true), { id: whole.id }).ok, "igpu still held by system");
  release(sd, "dualrig", ig2.id);
  assert.ok(tryAcquire(sd, "dualrig", req("runner", "trial", true), { id: whole.id }).ok, "both free: the whole box");
  assert.deepEqual(gpuStatus(sd, "dualrig:r9700").waiters.map((w) => w.who), ["late"]);
  assert.deepEqual(gpuStatus(sd, "dualrig:igpu").holders.map((h) => h.who), ["runner"], "a whole-box holder holds every device");
  assert.deepEqual(logOf(sd).filter((l) => l.event === "acquire").map((l) => [l.who, l.devices?.join("+") ?? "all"]), [["kernels", "igpu"], ["native", "r9700"], ["system", "igpu"], ["runner", "all"]]);
  const lines = formatGpuLocks(sd, ["dualrig"], Date.now(), () => ["igpu", "r9700"]).join("\n");
  assert.match(lines, /^ {2}dualrig: 1 holder\(s\), 1 queued\n {4}dualrig:igpu: held by runner .*\n {4}dualrig:r9700: held by runner .*; queue: @r9700 late/);
});

test("queue fairness: a lane's queued jobs are capped per device; a short job goes ahead of longer ones of its priority until they age", () => {
  const sd = tmp("fair-");
  assert.ok(tryAcquire(sd, "dualrig", req("holder", "trial", true)).ok);
  const cap = { maxQueuedPerLane: 2 };
  assert.ok(!tryAcquire(sd, "dualrig:igpu", req("native", "other", true), cap).ok);
  assert.ok(!tryAcquire(sd, "dualrig:igpu", req("native", "other", true), cap).ok);
  assert.throws(() => tryAcquire(sd, "dualrig:igpu", req("native", "other", true), cap), /native already has 2 job\(s\) queued for dualrig:igpu/);
  assert.ok(!tryAcquire(sd, "dualrig:r9700", req("native", "other", true), cap).ok, "another device has its own cap");
  const short = tryAcquire(sd, "dualrig:igpu", { ...req("kernels", "other", true), short: true }, cap);
  assert.ok(!short.ok);
  assert.deepEqual(gpuStatus(sd, "dualrig:igpu").waiters.map((w) => w.who), ["kernels", "native", "native"], "the short job first");
  // Aged past maxWaitMin, a long job goes ahead of the short one: never starved.
  const f = path.join(sd, "gpu", "dualrig", "waiters");
  const first = fs.readdirSync(f).map((n) => JSON.parse(fs.readFileSync(path.join(f, n), "utf-8"))).find((w) => w.who === "native" && w.devices[0] === "igpu");
  fs.writeFileSync(path.join(f, `${first.id}.json`), JSON.stringify({ ...first, since: new Date(Date.now() - 30 * 60_000).toISOString() }));
  assert.equal(gpuStatus(sd, "dualrig:igpu").waiters[0].id, first.id);
  assert.ok(!tryAcquire(sd, "dualrig:igpu", { ...req("kernels", "trial", true), short: true }, { ...cap, id: short.id }).ok, "its own place is kept (no cap on a retry)");
});

test("lock-only machines (gpuLocks.lockOnly): acquire waits its turn and then holds detached until release; status shows it", () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", gpuLocks: { lockOnly: ["win-rig-04"] } }));
  const cli = (...a: string[]) => spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "gpu", ...a], { cwd: ws, encoding: "utf-8" });
  const a = cli("acquire", "win-rig-04", "--purpose", "rung d head_q6 mb", "--who", "gamma-prof", "--hold-min", "90");
  assert.equal(a.status, 0, a.stderr);
  const id = a.stdout.split("\n")[0];
  assert.match(a.stdout, /holding win-rig-04 until \d\d:\d\d UTC \(release it when done: loom-pi gpu release win-rig-04 /);
  // The CLI process has exited: the lock is still held.
  assert.match(cli("status", "win-rig-04").stdout, /win-rig-04: held by gamma-prof \(other: rung d head_q6 mb/);
  const busy = cli("acquire", "win-rig-04", "--purpose", "other lane", "--wait", "0");
  assert.equal(busy.status, 2);
  assert.match(busy.stderr, /held by gamma-prof/);
  assert.match(cli("release", "win-rig-04", id).stdout, /released/);
  assert.match(cli("status").stdout, /win-rig-04: free/);
  assert.match(cli("acquire", "win-rig-05", "--purpose", "x").stderr, /unknown GPU win-rig-05/);
});
