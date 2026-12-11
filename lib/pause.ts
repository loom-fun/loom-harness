/**
 * Pausing a run and resuming it later (docs/pause-resume.md).
 *
 * `loom-pi pause` writes pause.json. The session's supervisor carries it out: it asks the agent to checkpoint
 * (findings, a handoff) and end its turn, compacts once the run settles, and from then on holds everything:
 * no auto-continue, no inbox delivery, no scouts or overseer; loom_try refuses, the trial runner takes no new trial,
 * the budget clock stops. `loom-pi resume` checks what changed while paused (SDK, kernel, kit, config, protected
 * files), re-measures the champion after a long pause or a change, and hands the session a resume message (or
 * relaunches pi with --continue when it was closed).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Git } from "./git.ts";
import { verifyProtected } from "./protect.ts";
import { HARNESS_ROOT, type LoomConfig, fillTemplate, readConfigRaw } from "./config.ts";
import { floorsFrom, deviceKey, readCalibration } from "./calibrate.ts";
import { gatherConditions, sdkVersion } from "./conditions.ts";
import { emitEvent } from "./events.ts";
import { type Runner, lastJson } from "./exec.ts";
import { type Probe, markedPids, preflight } from "./gpu.ts";
import { markerOwner } from "./lockroot.ts";
import type { JobStore } from "./jobs.ts";
import { eligible } from "./runnerfair.ts";
import { hasRecipes } from "./recipe.ts";
import { Ledger } from "./ledger.ts";
import { shell, stopPid, localEnv } from "./platform.ts";
import { inFlight, liveRunning, queued, requeueRunning, running } from "./queue.ts";
import { cancelTrial } from "./stages.ts";
import { readState, updateState } from "./state.ts";
import { higherIsBetter } from "./stats.ts";
import { activeItem, items } from "./workqueue.ts";

export type PausePhase = "requested" | "checkpointing" | "paused" | "resuming";

export interface Snapshot {
  sdk?: string;
  skills?: string;
  kernel: string;
  host: string;
  /** The source tree's hash (what the agent works on). */
  source?: string;
  /** loom-distro.json as it was. */
  config: string;
  champion?: string;
}

export interface PauseRecord {
  phase: PausePhase;
  reason?: string;
  /** Stop a running trial instead of letting it finish. */
  now?: boolean;
  requestedAt: string;
  pausedAt?: string;
  snapshot?: Snapshot;
  /** Written by resume: what the agent is told when it starts again. */
  resumeMessage?: string;
}

const file = (stateDir: string) => path.join(stateDir, "pause.json");

export function readPause(stateDir: string): PauseRecord | undefined {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
}

export function writePause(stateDir: string, rec: PauseRecord): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(`${file(stateDir)}.tmp`, JSON.stringify(rec, null, 1));
  fs.renameSync(`${file(stateDir)}.tmp`, file(stateDir));
}

export const clearPause = (stateDir: string) => fs.rmSync(file(stateDir), { force: true });

/** Whether new work is held: from the request until resume hands over. */
export function holdsWork(stateDir: string): PauseRecord | undefined {
  const r = readPause(stateDir);
  return r && r.phase !== "resuming" ? r : undefined;
}

export const pausedText = (r: PauseRecord) => `the user paused the run${r.reason ? ` (${r.reason})` : ""} at ${r.requestedAt.slice(0, 16).replace("T", " ")} UTC`;

/* ------------------------------------------------------------------------------------------ */
/* the session's heartbeat: whether pi is running here                                         */

const beat = (stateDir: string) => path.join(stateDir, "session.json");

/**
 * What the session is doing, for watchers that do not run inside it (lib/digest.ts): idle since when, the longest
 * tool call in flight, and its terminal pane.
 */
export interface Beat {
  pid: number;
  ts: number;
  /** The agent is idle (its run ended) since this time. */
  idleSince?: number;
  /** The longest-running tool call in flight (not a wait by design: job_status, loom_try). */
  tool?: { what: string; since: number };
  /** HERDR_PANE_ID or TMUX_PANE of the session. */
  pane?: string;
}

export function heartbeat(stateDir: string, now = Date.now(), extra: Omit<Beat, "pid" | "ts"> = {}): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(beat(stateDir), JSON.stringify({ pid: process.pid, ts: now, ...extra }));
}

export function readBeat(stateDir: string): Beat | undefined {
  try {
    return JSON.parse(fs.readFileSync(beat(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
}

/**
 * Whether a pi session is running on this workspace: a fresh heartbeat (written by the current supervisor), or, for a
 * session started with older harness code that writes none, a process named pi whose working directory is the
 * workspace (Linux /proc). Missing such a session would make resume start a second one.
 */
export function sessionAlive(stateDir: string, now = Date.now(), workspace?: string): boolean {
  try {
    const b = JSON.parse(fs.readFileSync(beat(stateDir), "utf-8"));
    if (now - Number(b.ts) <= 30_000) {
      process.kill(Number(b.pid), 0);
      return true;
    }
  } catch {
    // no heartbeat, or a dead one: look for the process
  }
  return workspace ? piProcessIn(workspace) : false;
}

function piProcessIn(workspace: string): boolean {
  let pids: string[] = [];
  try {
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return false;
  }
  const want = path.resolve(workspace);
  return pids.some((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/comm`, "utf-8").trim() === "pi" && fs.readlinkSync(`/proc/${pid}/cwd`) === want;
    } catch {
      return false;
    }
  });
}

/* ------------------------------------------------------------------------------------------ */
/* what changed while paused                                                                    */

export async function snapshot(cfg: LoomConfig, git: Git | undefined, champion?: string): Promise<Snapshot> {
  const c = gatherConditions({ venv: cfg.venv, skillsDir: cfg.skillsDir });
  let config = "";
  try {
    config = fs.readFileSync(path.join(cfg.workspace, "loom-distro.json"), "utf-8");
  } catch {
    // no config file: defaults
  }
  const source = git ? await git.sourceHash().catch(() => undefined) : undefined;
  return { sdk: c.sdk, skills: c.skills, kernel: c.kernel, host: c.host, source, config, champion };
}

/** What differs between the snapshot at pause and now, in plain words. `blocking` ones need the user's decision. */
export function changesSince(cfg: LoomConfig, before: Snapshot, after: Snapshot): { changes: string[]; blocking: string[] } {
  const changes: string[] = [];
  const blocking: string[] = [];
  if (before.sdk !== after.sdk) changes.push(`hrx-loom SDK ${before.sdk ?? "?"} -> ${after.sdk ?? "?"}`);
  if (before.kernel !== after.kernel) changes.push(`OS kernel ${before.kernel} -> ${after.kernel}`);
  if (before.host !== after.host) blocking.push(`a different machine (${before.host} -> ${after.host})`);
  if (before.skills !== after.skills) changes.push("the loom skills (benchmark and gate scripts) changed");
  if (before.source !== after.source) changes.push("the source tree changed while paused");
  if (before.config !== after.config) changes.push("loom-distro.json changed");
  if (before.champion !== after.champion) blocking.push(`the champion changed while paused (${before.champion} -> ${after.champion})`);
  const prot = verifyProtected(cfg.workspace, cfg.stateDir, cfg.protect);
  if (prot.changed.length) blocking.push(`protected files changed: ${prot.changed.slice(0, 5).join(", ")} (approve with /loom-protect bless, or restore them)`);
  return { changes, blocking };
}

export const PAUSE_MESSAGE = (r: PauseRecord) =>
  `The user is pausing the run${r.reason ? ` (${r.reason})` : ""}. Do not start new work. Now: record with loom_note every finding, decision and lever conclusion not yet written, update the queue item in progress (loom_queue: leave it in progress if unfinished), and write exactly one loom_note of kind handoff: what you were doing, the exact next three steps, and anything half-edited in the working tree. Then end your turn. The run resumes later from your handoff.`;

export function resumeText(i: { pausedMin: number; changes: string[]; reanchor?: string; handoff?: string; item?: string; reason?: string }): string {
  const h = i.pausedMin >= 90 ? `${(i.pausedMin / 60).toFixed(1)} h` : `${Math.round(i.pausedMin)} min`;
  return [
    `The run is resumed after a pause of ${h}${i.reason ? ` (${i.reason})` : ""}.`,
    i.changes.length ? `Changed while paused: ${i.changes.join("; ")}.` : "Nothing changed on this machine while paused.",
    i.reanchor ? `Re-measured the champion: ${i.reanchor}` : "",
    i.item ? `In progress: ${i.item}.` : "",
    i.handoff ? `Your handoff:\n${i.handoff}` : "",
    "Re-read the queue (loom_queue list) and continue from your handoff.",
  ]
    .filter(Boolean)
    .join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* the commands                                                                                 */

export const RUNNER_JOB = "loom-trials";

/** Fresh disk check of `boxes[].enabled`: prevents a long-lived session with stale in-memory cfg from spawning a newly disabled box. */
function enabledBoxesNow(cfg: LoomConfig): Array<{ name: string; enabled: boolean }> {
  const file = path.join(cfg.workspace, "loom-distro.json");
  if (fs.existsSync(file)) {
    try {
      const raw = readConfigRaw(file); // with its extends chain
      if (Array.isArray(raw?.boxes)) {
        const disk = new Map<string, boolean>();
        for (const b of raw.boxes) if (b?.name) disk.set(String(b.name), b.enabled !== false);
        return cfg.boxes.filter((b) => b.enabled && disk.get(b.name) !== false);
      }
    } catch {
      // fall through to cfg.boxes
    }
  }
  return cfg.boxes.filter((b) => b.enabled);
}

/** The loom_submit runner job (scripts/submit-run.mjs): one per workspace, when it has recipes. */
export const SUBMIT_JOB = "loom-submit";
export const submitRunnerJob = (cfg: LoomConfig) => ({ name: SUBMIT_JOB, cmd: `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/submit-run.mjs" "${cfg.workspace}"` });

/** The trial runner jobs: the local one and one per enabled box (lib/box.ts), each a trial-run.mjs; with recipes, the submit runner. */
export function runnerJobs(cfg: LoomConfig): Array<{ name: string; cmd: string }> {
  const run = `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/trial-run.mjs" "${cfg.workspace}"`;
  return [{ name: RUNNER_JOB, cmd: run }, ...enabledBoxesNow(cfg).map((b) => ({ name: `${RUNNER_JOB}-${b.name}`, cmd: `${run} --box ${b.name}` })), ...(hasRecipes(cfg) ? [submitRunnerJob(cfg)] : [])];
}

/** Start the submit runner unless it runs (it exits when no recipe item is queued). */
export function startSubmitRunner(cfg: LoomConfig, store: JobStore): void {
  if (store.status(SUBMIT_JOB)?.state !== "running") store.start({ name: SUBMIT_JOB, cmd: submitRunnerJob(cfg).cmd, cwd: cfg.workspace, memoryMax: cfg.jobs?.memoryMaxGB });
}

/**
 * Runner jobs the session's tick should start: not running, with a queued trial their machine may run, and not just
 * refused (exit 3: a failed box preflight or a dirty checkout, within the last 10 min; it would refuse again). Before,
 * the tick looked at the local runner only: with it busy, a halo runner that stopped for a reload was never started
 * again and a long trial (trial.focusBoxes: halo only) waited (t100, 2026-11-26 01:09).
 */
export function runnersToStart(cfg: LoomConfig, store: JobStore, queuedAll: Array<{ focus?: string; box?: string; fix?: boolean; perfExemptReason?: string; recipe?: string }>, now = Date.now()): Array<{ name: string; cmd: string }> {
  // loom_submit candidates are the submit runner's; trial runners judge the rest.
  const queuedInputs = queuedAll.filter((i) => !i.recipe);
  return runnerJobs(cfg).filter((j) => {
    const st = store.status(j.name);
    if (st?.state === "running") return false;
    if (j.name === SUBMIT_JOB) return queuedAll.some((i) => !!i.recipe);
    const isLocal = j.name === RUNNER_JOB;
    // Box runners back off 10 min after a failed preflight (exit 3); local runner restarts immediately whenever a queued trial can run on local.
    if (!isLocal && st?.exitCode === 3 && now - (Date.parse(st.startedAt) + st.seconds * 1000) < 10 * 60_000) return false;
    const machine = isLocal ? "local" : j.name.slice(RUNNER_JOB.length + 1);
    if (queuedInputs.some((i) => eligible(cfg, i, machine))) return true;
    // When trial.localTimed=false + trial.spread.enabled, keep the local runner starting whenever a remote box has
    // queued or running trials so local executes timing-free spread gates in parallel (~21 min saved on rig3/keep).
    if (isLocal && cfg.trial.spread?.enabled && cfg.commands.gate && (queuedInputs.length > 0 || liveRunning(cfg.stateDir).length > 0)) {
      return true;
    }
    return false;
  });
}

/** Start any stopped runner (including local after runnerLingerMin) that has an eligible queued trial. Returns started job names. */
export function ensureRunners(cfg: LoomConfig, store: JobStore, queuedInputs: Array<{ focus?: string; box?: string; fix?: boolean; perfExemptReason?: string; recipe?: string }>, now = Date.now()): string[] {
  const started: string[] = [];
  for (const j of runnersToStart(cfg, store, queuedInputs, now)) {
    store.start({ name: j.name, cmd: j.cmd, cwd: cfg.workspace, memoryMax: cfg.jobs?.memoryMaxGB });
    started.push(j.name);
  }
  return started;
}

/** Start every runner job that is not running (each exits when the queue is empty). */
export function startRunners(cfg: LoomConfig, store: JobStore): void {
  for (const j of runnerJobs(cfg)) if (j.name !== SUBMIT_JOB && store.status(j.name)?.state !== "running") store.start({ name: j.name, cmd: j.cmd, cwd: cfg.workspace, memoryMax: cfg.jobs?.memoryMaxGB });
}

/** Stop all active trial runners, finish/release/automain/numgate/other workspace jobs, requeue running trials, and clear state activity. */
async function stopActiveWork(cfg: LoomConfig, d: { run: Runner; store: JobStore }): Promise<{ requeued: string[]; jobs: string[] }> {
  const activeTrials = running(cfg.stateDir).map((i) => i.frozen.trial);
  const jobNames = new Set<string>(runnerJobs(cfg).map((j) => j.name));
  for (const j of d.store.list()) if (j.state === "running") jobNames.add(j.name);
  const stoppedJobs: string[] = [];
  for (const name of jobNames) {
    if (d.store.status(name)?.state === "running") {
      if (await d.store.stop(name)) stoppedJobs.push(name);
    }
  }
  for (const t of activeTrials) {
    cancelTrial(cfg.stateDir, t);
    for (const pid of markedPids(t, markerOwner(cfg))) await stopPid(d.run, pid).catch(() => undefined);
  }
  const requeued = requeueRunning(cfg.stateDir);
  updateState(cfg.stateDir, (s) => {
    delete s.busy;
    delete s.measuring;
    delete s.measuringAll;
    delete s.boxes;
    delete s.pkgsInUse;
  });
  return { requeued, jobs: stoppedJobs };
}

export async function pauseRun(cfg: LoomConfig, d: { run: Runner; git?: Git; store: JobStore }, opts: { now?: boolean; reason?: string } = {}, now = new Date()): Promise<string> {
  const cur = holdsWork(cfg.stateDir);
  if (cur) {
    const since = cur.requestedAt.slice(0, 16).replace("T", " ");
    const label = cur.phase === "paused" ? "paused" : `pausing (${cur.phase})`;
    if (!opts.now) return `Already ${label} since ${since} UTC.`;
    // Escalate a graceful pause/pausing to --now: stop running trials, finish/automain/autorelease/numgate/other jobs.
    const { requeued, jobs } = await stopActiveWork(cfg, d);
    writePause(cfg.stateDir, { ...cur, now: true, ...(opts.reason ? { reason: opts.reason } : {}) });
    const parts: string[] = [];
    if (requeued.length) parts.push(`requeued ${requeued.join(", ")} at the head of the queue`);
    if (jobs.length) parts.push(`stopped jobs: ${jobs.join(", ")}`);
    return parts.length
      ? `Already ${label} since ${since} UTC; escalated with --now (${parts.join("; ")}).`
      : `Already ${label} since ${since} UTC; --now checked: no active trials or jobs running.`;
  }
  const st = readState(cfg.stateDir);
  const snap = await snapshot(cfg, d.git, st.champion?.label);
  const lines: string[] = [];
  if (opts.now) {
    const { requeued, jobs } = await stopActiveWork(cfg, d);
    if (requeued.length) lines.push(`stopped ${requeued.join(", ")} and put it back at the head of the queue (it runs again on resume)`);
    const nonRunner = jobs.filter((n) => !runnerJobs(cfg).some((r) => r.name === n));
    if (nonRunner.length) lines.push(`stopped jobs: ${nonRunner.join(", ")}`);
  } else if (running(cfg.stateDir).length) lines.push(`${running(cfg.stateDir).map((i) => i.frozen.trial).join(", ")} finishes first; queued trials wait`);
  const live = sessionAlive(cfg.stateDir, now.getTime(), cfg.workspace);
  const rec: PauseRecord = { phase: live ? "requested" : "paused", reason: opts.reason, now: opts.now, requestedAt: now.toISOString(), snapshot: snap, ...(live ? {} : { pausedAt: now.toISOString() }) };
  writePause(cfg.stateDir, rec);
  if (!live) {
    updateState(cfg.stateDir, (s) => {
      if (s.budget && !s.budget.pausedAt) s.budget.pausedAt = now.toISOString();
    });
    emitEvent(cfg, "paused", `paused${opts.reason ? ` (${opts.reason})` : ""} with no session running; resume with loom-pi resume`);
  }
  lines.unshift(live ? "pause requested: the agent writes its checkpoint and handoff, the session compacts, then everything is held (watch for the paused event)" : "paused (no session is running here)");
  return lines.join("\n");
}

export interface ResumeDeps {
  run: Runner;
  git?: Git;
  store: JobStore;
  probe: Probe;
  /** Start the trial runner (the same job loom_try starts). */
  startRunner: () => void;
}

/** Measure the champion a few times and compare with its stored metrics: has this machine moved while paused? */
async function reanchor(cfg: LoomConfig, d: ResumeDeps, runs: number): Promise<string> {
  const st = readState(cfg.stateDir);
  if (!st.champion?.pkg || !cfg.commands.perf) return "skipped (no champion package or perf command)";
  const pf = await preflight(cfg, d.probe);
  if (!pf.ok) return `skipped: ${pf.refusals.join("; ")}`;
  const vals: Record<string, number[]> = {};
  for (let i = 0; i < runs; i++) {
    const cmd = fillTemplate(cfg.commands.perf, { pkg: st.champion.pkg, label: "reanchor", src: "", workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: "reanchor" });
    const r = await d.run(...shell(cmd), { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 3_600_000 });
    const j = lastJson(r.stdout);
    if (r.code !== 0 || !j) return `failed: the perf command produced no metrics (exit ${r.code})`;
    for (const [k, v] of Object.entries(j)) if (typeof v === "number") (vals[k] ??= []).push(v);
  }
  const floors = floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv))), cfg);
  const keys = (cfg.measure.primary.length ? cfg.measure.primary : Object.keys(vals)).filter((k) => vals[k] && st.champion!.metrics[k] !== undefined);
  const drift = keys.map((k) => {
    const mean = vals[k].reduce((a, b) => a + b, 0) / vals[k].length;
    const pct = ((mean - st.champion!.metrics[k]) / st.champion!.metrics[k]) * 100 * (higherIsBetter(k) ? 1 : -1);
    return { k, mean, pct, beyond: Math.abs(pct) > Math.max(cfg.noiseFloorPct, floors[k] ?? 0) };
  });
  const text = drift.map((x) => `${x.k} ${x.pct >= 0 ? "+" : ""}${x.pct.toFixed(2)}%`).join(", ");
  const moved = drift.filter((x) => x.beyond);
  const ledger = new Ledger(cfg.ledgerPath);
  ledger.append({ kind: "task", label: "reanchor", verdict: moved.length ? "drift" : "same", text, evidence: st.champion.label });
  if (!moved.length) return `${text} against its stored numbers: within the noise floor, nothing to update.`;
  updateState(cfg.stateDir, (s) => {
    for (const x of moved) s.champion!.metrics[x.k] = x.mean;
  });
  return `${text} against its stored numbers: this machine has moved (${moved.map((x) => x.k).join(", ")}), so the champion's numbers are updated. Trials compare against both arms measured now, so they stay valid; consider a fresh calibration (try.mjs --calibrate) before reading small differences.`;
}

export async function resumeRun(cfg: LoomConfig, d: ResumeDeps, opts: { skipChecks?: boolean; force?: boolean } = {}, now = new Date()): Promise<{ text: string; relaunch: boolean; resumed: boolean }> {
  const rec = readPause(cfg.stateDir);
  if (!rec) return { text: "Not paused.", relaunch: false, resumed: false };
  if (rec.phase === "resuming") return { text: "Already resuming: the session picks it up within seconds.", relaunch: !sessionAlive(cfg.stateDir, Date.now(), cfg.workspace), resumed: true };
  if (rec.phase !== "paused" && !opts.force) return { text: `The pause is still in progress (${rec.phase}): the agent is writing its checkpoint. Wait for the paused event, or resume with --force.`, relaunch: false, resumed: false };
  const st = readState(cfg.stateDir);
  const after = await snapshot(cfg, d.git, st.champion?.label);
  const { changes, blocking } = rec.snapshot ? changesSince(cfg, rec.snapshot, after) : { changes: [], blocking: [] };
  if (blocking.length && !opts.force) return { text: `Not resumed: ${blocking.join("; ")}. Decide, then resume (--force to resume anyway).`, relaunch: false, resumed: false };
  const pausedMin = (now.getTime() - Date.parse(rec.pausedAt ?? rec.requestedAt)) / 60_000;
  let re: string | undefined;
  if (!opts.skipChecks && (pausedMin >= cfg.resume.reanchorAfterH * 60 || changes.length)) re = await reanchor(cfg, d, cfg.resume.reanchorRuns);
  updateState(cfg.stateDir, (s) => {
    if (s.budget?.pausedAt) {
      s.budget.pausedMs = (s.budget.pausedMs ?? 0) + (now.getTime() - Date.parse(s.budget.pausedAt));
      delete s.budget.pausedAt;
    }
  });
  const ledger = new Ledger(cfg.ledgerPath);
  const handoff = ledger.notes(["handoff"]).find((n) => n.ts >= rec.requestedAt)?.text;
  const act = activeItem(items(cfg.stateDir));
  const message = resumeText({ pausedMin, changes, reanchor: re, handoff, item: act ? `${act.id} ${act.title}` : undefined, reason: rec.reason });
  writePause(cfg.stateDir, { ...rec, phase: "resuming", resumeMessage: message });
  if (queued(cfg.stateDir).length && !running(cfg.stateDir).length) d.startRunner();
  const relaunch = !sessionAlive(cfg.stateDir, now.getTime(), cfg.workspace);
  return { text: `${message}\n\n${relaunch ? "No session is running here: starting pi again with --continue." : "The running session picks this up within seconds."}${inFlight(cfg.stateDir).length ? `\nTrials in the queue: ${inFlight(cfg.stateDir).map((i) => i.frozen.trial).join(", ")}.` : ""}`, relaunch, resumed: true };
}
