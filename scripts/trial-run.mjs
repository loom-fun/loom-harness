// The background trial runner: drains the queue one trial at a time, writing each report to results/.
//
//   node trial-run.mjs WORKSPACE [--box NAME]
//
// Started as a job by loom_try when trials run asynchronously; exits when the queue is empty. With --box, the GPU
// stages run on that box (lib/box.ts); both runners take trials from the same queue.

import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ws = process.argv[2];
const boxName = process.argv.includes("--box") ? process.argv[process.argv.indexOf("--box") + 1] : undefined;
if (!ws) {
  console.error("usage: trial-run.mjs WORKSPACE [--box NAME]");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Git } = await import("../lib/git.ts");
const { systemProbe } = await import("../lib/gpu.ts");
const { Ledger } = await import("../lib/ledger.ts");
const { JobStore } = await import("../lib/jobs.ts");
const { readOwned } = await import("../lib/owned.ts");
const { Trace } = await import("../lib/trace.ts");
const { gatherConditions } = await import("../lib/conditions.ts");
const { finish, liveRunning, queued, recoverStale, takeNext } = await import("../lib/queue.ts");
const { runFrozen } = await import("../lib/trial.ts");
const { holdsWork } = await import("../lib/pause.ts");
const { LOADED_VERSION, dirtyRefusal, recordLoaded, runnerStale } = await import("../lib/version.ts");
const { clearTrialActivity, readState, updateState } = await import("../lib/state.ts");
const { championCheckDue, runChampionCheck } = await import("../lib/championcheck.ts");

const { boxConfig, boxProbe, findBox } = await import("../lib/box.ts");
const local = loadConfig(ws);
const boxDisabledOnDisk = () => {
  if (!boxName) return false;
  try {
    const fresh = loadConfig(ws);
    const b = fresh.boxes.find((x) => x.name === boxName);
    return !b || !b.enabled;
  } catch {
    return false;
  }
};
if (boxName && boxDisabledOnDisk()) {
  console.log(`box ${boxName} is disabled (enabled: false) in loom-distro.json; exiting without connecting`);
  process.exit(0);
}
const cfg = boxName ? boxConfig(local, findBox(local, boxName)) : local;
await new Git(defaultRunner, cfg.workspace, cfg.source).excludePatterns(cfg.sourceIgnore).catch(() => undefined);
// Trials left in running/ by a runner that died (a live runner's are left alone).
for (const t of recoverStale(cfg.stateDir)) console.log(`recovered ${t} left by a previous runner`);
// If this box runner just started (or local runner started with nothing live), drop any leftover slot in state.json
// whose trial is no longer in liveRunning (e.g. left by an earlier crash or pre-fix audit).
{
  const live = new Set(liveRunning(cfg.stateDir).map((i) => i.frozen.trial));
  updateState(cfg.stateDir, (s) => {
    if (boxName) {
      const b = s.boxes?.[boxName];
      if (b && !live.has(b.trial)) delete s.boxes[boxName];
    } else {
      const busyTrial = s.busy ? /^(t\d+)\b/.exec(s.busy)?.[1] : undefined;
      if (busyTrial && !live.has(busyTrial)) clearTrialActivity(s, busyTrial);
      if (s.measuring?.trial && /^t\d+$/.test(s.measuring.trial) && !live.has(s.measuring.trial)) clearTrialActivity(s, s.measuring.trial);
    }
  });
}
// Stage tasks (trial.spread) of trials no longer in flight, or held by a runner that died.
{
  const { recoverTasks } = await import("../lib/stages.ts");
  const { inFlight } = await import("../lib/queue.ts");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return e.code === "EPERM";
    }
  };
  for (const m of recoverTasks(cfg.stateDir, new Set(inFlight(cfg.stateDir).map((i) => i.frozen.trial)), alive)) console.log(`stage tasks: ${m}`);
}
const deps = {
  cfg,
  run: defaultRunner,
  ledger: new Ledger(cfg.ledgerPath),
  git: new Git(defaultRunner, cfg.workspace, cfg.source),
  // Tests run the runner as a real process; LOOM_DISTRO_FAKE_PROBE (honored only under LOOM_DISTRO_TEST) makes it see a
  // quiet machine, so a test does not depend on what else is running on the GPU.
  probe: boxName
    ? boxProbe
    : process.env.LOOM_DISTRO_TEST && process.env.LOOM_DISTRO_FAKE_PROBE === "quiet"
      ? { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 }
      : systemProbe(cfg, defaultRunner),
  trace: new Trace(cfg.traceDir, { session: boxName ? `trial-runner-${boxName}` : "trial-runner" }),
  box: boxName,
  conditions: () => gatherConditions({ venv: cfg.venv, skillsDir: cfg.skillsDir }),
  // This runner is itself a job: servers its perf commands start descend from it and are ours.
  owned: () => ({
    pids: new Set(readOwned(cfg.stateDir).map((o) => o.pid)),
    roots: new Set([process.pid, ...new JobStore(path.join(cfg.stateDir, "jobs")).list().filter((j) => j.state === "running").map((j) => j.pid)]),
  }),
};
// A pause holds the queue: queued trials stay queued (frozen) until resume starts a runner again.
// A held box (lib/box.ts holdBox: an A/A or a debug run on it) takes no trial until it is released.
const { boxHeld } = await import("../lib/box.ts");
const waitForBox = async () => {
  for (let h = boxName && boxHeld(cfg.stateDir, boxName); h; h = boxHeld(cfg.stateDir, boxName)) {
    console.log(`box ${boxName} held (${h.reason}); waiting`);
    await new Promise((r) => setTimeout(r, 30_000));
  }
};
// trial.boxRetry (lib/boxretry.ts): after the box dropped a trial's ssh connection, take nothing until it answers ssh
// again; past waitMin, one infra event.
const { sshDropped } = await import("../lib/boxretry.ts");
let boxDropped = false;
const waitReachable = async () => {
  if (!boxName || !boxDropped) return;
  const { spawnSync } = await import("node:child_process");
  const box = findBox(local, boxName);
  const since = Date.now();
  const waitMin = local.trial.boxRetry?.waitMin ?? 10;
  let told = false;
  while (!stop()) {
    const r = spawnSync(box.sshBin, [...box.sshArgs, "-o", "ConnectTimeout=20", "-o", "BatchMode=yes", box.host, "true"], { encoding: "utf-8", timeout: 60_000 });
    if (r.status === 0) {
      console.log(`box ${boxName} answers ssh again (${Math.round((Date.now() - since) / 1000)} s after the drop was seen)`);
      boxDropped = false;
      return;
    }
    if (!told && Date.now() - since >= waitMin * 60_000) {
      told = true;
      emitEvent(cfg, "infra", `box ${boxName} has not answered ssh for ${waitMin} min since it dropped a trial's connection; its runner takes no trial until it does`, { box: boxName });
    }
    console.log(`box ${boxName} does not answer ssh (${(r.stderr || r.error?.message || "").trim().slice(0, 160)}); waiting`);
    await new Promise((res) => setTimeout(res, 30_000));
  }
};
// Never run uncommitted harness code: refuse to start on a dirty checkout, and stop between trials if it becomes dirty
// (the scripts a trial runs, perf_decode.py and the rest, are read from disk at each stage). One event per dirty state.
const { emitEvent } = await import("../lib/events.ts");
// A harness update lands with git (cherry-pick, merge): its files are written one by one, so the checkout is dirty for
// a moment. That is a pause, not a refusal: only a checkout dirty for DIRTY_GRACE_MS is refused (and reported). On
// 2026-11-25 a runner polled during a landing, refused, and exited, and no trial ran until a person noticed.
const DIRTY_GRACE_MS = Number(process.env.LOOM_DISTRO_DIRTY_GRACE_MS ?? 60_000);
let dirtySince;
const dirtyTransient = () => {
  if (!dirtyRefusal()) {
    dirtySince = undefined;
    return false;
  }
  dirtySince ??= Date.now();
  return Date.now() - dirtySince < DIRTY_GRACE_MS;
};
const dirty = () => {
  const why = dirtyRefusal();
  if (!why) return false;
  if (dirtyTransient()) return true;
  console.error(`trial runner not running trials: ${why}`);
  let first = false;
  updateState(cfg.stateDir, (s) => {
    first = s.runnerDirty !== why;
    s.runnerDirty = why;
  });
  if (first) emitEvent(cfg, "stalled", `trial runner refused: ${why}`);
  return true;
};
while (dirty() && dirtyTransient()) await new Promise((r) => setTimeout(r, 2000));
if (dirty()) process.exit(3);
updateState(cfg.stateDir, (s) => {
  delete s.runnerDirty;
});
// The code this runner runs. When the session reloads onto other code, stop between trials: the session's tick starts
// a runner again on its code (lib/version.ts), so the verdict path never runs older code than the session.
const role = boxName ? `runner-${boxName}` : "runner";
const startedAt = new Date().toISOString();
recordLoaded(cfg.stateDir, role);
const stale = () => {
  const why = runnerStale(readState(cfg.stateDir), LOADED_VERSION, startedAt);
  if (why) console.log(`stopping between trials: ${why}`);
  return !!why;
};
// The gate on the champion itself, between trials, when it is due (quality.championCheck; lib/championcheck.ts).
const checkChampion = async () => {
  if (boxName || !championCheckDue(cfg)) return;
  const r = await runChampionCheck(deps).catch((e) => ({ status: "skipped", detail: e.message }));
  console.log(`champion check: ${r.status}: ${r.detail.split("\n")[0].slice(0, 200)}`);
};
// The GPU lock (gpuLocks.enabled; lib/gpulock.ts): taken before the champion check and the trial, released after each
// trial so other GPU users queued behind it get their turn (trials still go first: priority trial).
const { acquire: gpuAcquire } = await import("../lib/gpulock.ts");
const gpuName = boxName ?? "local";
const wsTag = (await import("../lib/lockroot.ts")).workspaceTag(cfg.workspace);
const { acceptSpreadTask, clearIdle, eligible, localTimedAllowed, markIdle, shouldYield } = await import("../lib/runnerfair.ts");
let gpu;
const takeGpu = async () => {
  if (!cfg.gpuLocks.enabled || gpu) return;
  const isTimed = boxName ? true : localTimedAllowed(local);
  gpu = await gpuAcquire(cfg.stateDir, gpuName, { who: role, purpose: isTimed ? "trials" : "spread-gate", priority: "trial", timing: isTimed, ws: wsTag, weight: local.gpuShare }, { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (why) => console.log(`waiting for GPU ${gpuName}: ${why}`) });
};
const dropGpu = () => {
  gpu?.release();
  gpu = undefined;
};
// Fair placement (lib/runnerfair.ts): an idle runner lingers for trial.runnerLingerMin, and the one idle longest takes
// the next trial.
const mine = () => queued(cfg.stateDir).filter((it) => !it.input.recipe && eligible(local, it.input, gpuName));
const lingerMs = (cfg.trial.runnerLingerMin ?? 0) * 60_000;
const stop = () => holdsWork(cfg.stateDir) || stale() || dirty() || boxDisabledOnDisk();
const next = async () => {
  if (stop()) return undefined;
  await waitForBox();
  await waitReachable();
  if (stop()) return undefined;
  const ours = mine();
  if (lingerMs && ours.length && shouldYield(cfg.stateDir, gpuName, Date.now(), undefined, (peer) => eligible(local, ours[0].input, peer))) return undefined;
  // A waiter aged past gpuLocks.maxWaitMin (a release, auto-main) gets the GPU before this runner's next trial: held
  // across trials, the lock is never free for aging to act on.
  if (gpu && cfg.gpuLocks.enabled) {
    const { agedWaiter } = await import("../lib/gpulock.ts");
    const w = agedWaiter(cfg.stateDir, gpuName, cfg.gpuLocks.maxWaitMin);
    if (w) {
      console.log(`yielding ${gpuName} to ${w.who} (${w.priority}: ${w.purpose}), waiting since ${w.since.slice(11, 16)} UTC`);
      dropGpu();
    }
  }
  // Champion check needs the GPU lock on local; queued trials take the GPU lock inside runFrozen's beforeGpu ONLY
  // after CPU stages (rebase, build, lint, kernels, serve-check, no-op) pass (~20 GPU-h of lock overhead reclaimed).
  if (!boxName && championCheckDue(cfg)) {
    await takeGpu();
    try {
      await checkChampion();
    } finally {
      dropGpu();
    }
  }
  // A loom_submit candidate (input.recipe) is submit-run.mjs's, never this runner's.
  const item = stale() ? undefined : takeNext(cfg.stateDir, process.pid, (it) => !it.input.recipe && eligible(local, it.input, gpuName));
  return item;
};
// A box runner first checks that the box can run what a winning trial needs there (commands.boxPreflight): an
// environment gap is found now, not after a trial has passed perf and every guard.
if (boxName) {
  const { runBoxPreflight } = await import("../lib/boxpreflight.ts");
  const pf = await runBoxPreflight(cfg, boxName, deps.git, defaultRunner);
  if (!pf.ok) {
    console.log(`box ${boxName}: preflight failed, taking no trial: ${pf.detail}`);
    process.exit(3);
  }
  if (!pf.skipped) console.log(`box ${boxName}: preflight passed`);
}
// Trial spread (lib/spread.ts): with no trial for this machine, run another trial's guard (a stage task) here.
const { finishTask, takeTask } = await import("../lib/stages.ts");
const { runGateHere, runTaskHere } = await import("../lib/spread.ts");
const { deviceKey, floorsFrom, readCalibration } = await import("../lib/calibrate.ts");
const { sdkVersion } = await import("../lib/conditions.ts");
const { focusGuards } = await import("../lib/trial.ts");
const myCal = () => readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv), boxName));
// A gate task needs no calibration (it judges correctness, not time — allowed on local even with trial.localTimed=false);
// a guard task is timed and requires full eligibility + calibration.
const acceptTask = (t) => acceptSpreadTask(local, t, gpuName) && (t.kind === "gate" ? !!cfg.commands.gate : !!myCal());
const stageTask = async () => {
  if (!local.trial.spread?.enabled || stop()) return false;
  const task = takeTask(cfg.stateDir, acceptTask, process.pid, gpuName);
  if (!task) return false;
  clearIdle(cfg.stateDir, gpuName);
  console.log(`running ${task.trial} ${task.kind === "gate" ? "gate" : `guard ${task.guard}`} (a stage task from ${task.owner})`);
  try {
    await takeGpu();
    if (task.kind === "gate") {
      // Preemptible: a trial queued for this machine stops it (it goes back to the queue); a cancelled trial drops it.
      const how = await runGateHere({ cfg, t: task, machine: gpuName, box: boxName, wantsMachine: () => mine().length > 0 });
      console.log(`${task.trial} gate: ${how}`);
      return true;
    }
    const floors = floorsFrom(myCal(), cfg);
    const r = await runTaskHere({ cfg, t: task, machine: gpuName, box: boxName, probe: deps.probe, run: defaultRunner, guards: [...focusGuards(cfg, task.focus, floors), ...cfg.measure.guards], floors });
    console.log(`${task.trial} guard ${task.guard}: ${r.result.verdict}`);
  } catch (e) {
    finishTask(cfg.stateDir, { id: task.id, trial: task.trial, machine: gpuName, result: { name: task.guard, verdict: "error", pairs: 0, metrics: [], detail: `the runner failed: ${e.message}` }, at: new Date().toISOString() });
  } finally {
    dropGpu();
  }
  return true;
};
let idleSince = Date.now();
for (;;) {
  if (lingerMs) markIdle(cfg.stateDir, gpuName, idleSince);
  const item = await next();
  if (!item && (await stageTask())) {
    idleSince = Date.now();
    continue;
  }
  if (!item) {
    // A landing in progress: wait for it rather than exit.
    if (dirtyTransient()) {
      await new Promise((r) => setTimeout(r, 2000));
      continue;
    }
    // Keep the local spread-gate worker alive while a remote box has an active trial so it picks up postGate()
    // in parallel instead of exiting before the box finishes build/perf.
    if (!boxName && local.trial.spread?.enabled && cfg.commands.gate && !stop() && liveRunning(cfg.stateDir).some((i) => !i.input.recipe)) {
      idleSince = Date.now();
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }
    if (!lingerMs || stop() || Date.now() - idleSince >= lingerMs) break;
    await new Promise((r) => setTimeout(r, 5000));
    continue;
  }
  clearIdle(cfg.stateDir, gpuName);
  console.log(`running ${item.frozen.trial} ${item.input.lever}`);
  let report;
  try {
    report = await runFrozen({ ...deps, beforeGpu: async () => { await takeGpu(); return dropGpu; } }, item.input, item.frozen);
  } catch (e) {
    report = { trial: item.frozen.trial, status: "unmeasured", summary: `${item.frozen.trial} ${item.input.lever}: could not measure: the harness failed: ${e.message}. Submit it again as is.` };
  } finally {
    dropGpu();
  }
  finish(cfg.stateDir, item.frozen.trial, { trial: report.trial, status: report.status, summary: report.summary });
  console.log(`${item.frozen.trial}: ${report.status}`);
  if (boxName && local.trial.boxRetry?.enabled && report.status === "unmeasured" && sshDropped(report.cause)) boxDropped = true;
  // The trial's source tree was shipped to the box for its gate and scenarios: remove it there (and any left over).
  if (boxName) {
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(path.dirname(fileURLToPath(import.meta.url)), "box-exec.mjs"), ws, boxName, "--prune-trees"], { encoding: "utf-8", timeout: 120_000 });
    if (r.status !== 0) console.log(`box ${boxName}: removing trial trees there failed: ${(r.stderr || r.stdout || "").trim().slice(0, 200)}`);
  }
  idleSince = Date.now();
}
clearIdle(cfg.stateDir, gpuName);
