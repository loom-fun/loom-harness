// Trial spread (trial.spread; harness_tasks/trial_spread_20261125.md, approved 2026-11-25): a trial's guard regimes
// fan out to idle runners on other machines. Each guard's champion and trial arms run on one machine with its floors;
// perf never spreads. The owner (the trial's own runner) posts the most expensive guards as stage tasks (lib/stages.ts),
// runs the rest itself, reclaims any task nobody took, and waits for the others. The first failure cancels the rest.
// A guard on another machine that measures the trial's decisive metric must agree in sign with the win.
import { spawn } from "node:child_process";
import { waitCpuQuiet } from "./box.ts";
import { type GuardRegime, type LoomConfig, fillTemplate } from "./config.ts";
import { type Runner, lastJson, tailText } from "./exec.ts";
import type { Probe } from "./gpu.ts";
import { type GuardResult, orderGuards, runGuards } from "./guards.ts";
import { commandEnv, localEnv, shell } from "./platform.ts";
import { wrapMemoryCap } from "./memcap.ts";
import { TAG_VAR, killTagged, newTag, tagValue, taggedPids } from "./proctag.ts";
import { fmtPct } from "./measure.ts";
import { acceptSpreadTask, eligible, idlePeers } from "./runnerfair.ts";
import * as S from "./stages.ts";

export type Spread = "auto" | "off" | number;

export interface SpreadDeps {
  sd: string;
  cfg: LoomConfig;
  trial: string;
  /** This runner's machine ("local" or a box name). */
  me: string;
  input: { focus?: string; box?: string; spread?: Spread };
  task: Pick<S.StageTask, "champPkg" | "trialPkg" | "env" | "vars" | "decisive" | "seeds">;
  /** Whether a machine has an A/A calibration for the current SDK (else it takes no guard task: its floors would be guesses). */
  calibrated: (machine: string) => boolean;
  /** Run guards here (the trial's own runGuards), stopping between pairs when stop() says so. */
  runLocal: (guards: GuardRegime[], stop: () => boolean) => Promise<GuardResult[]>;
  costs?: Record<string, number>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  pollMs?: number;
  /** How long to wait for a task another runner is running after this runner's own guards ended, before running it here. */
  maxWaitMin?: number;
  /** The idle machines that may take tasks now (default: from lib/runnerfair.ts markers). */
  peers?: () => string[];
  /** A stage task that stalled (the owner gives up waiting): a "stalled" event for the supervisor. */
  onStall?: (text: string) => void;
}

/** Idle runners on other machines that may run this trial's guards. */
export function spreadPeers(d: Pick<SpreadDeps, "sd" | "cfg" | "me" | "input" | "calibrated">): string[] {
  return idlePeers(d.sd)
    .map((p) => p.name)
    .filter((n) => n !== d.me && eligible(d.cfg, d.input, n) && d.calibrated(n));
}

/**
 * Idle runners on other machines that may run this trial's timing-free correctness gate.
 * Uses `acceptSpreadTask({ kind: "gate" })` rather than `eligible()`, so `local` accepts spread gates even when
 * `trial.localTimed === false` or `trial.focusBoxes` restricts timed work to remote boxes (e.g. rig3).
 */
export function gatePeers(d: Pick<SpreadDeps, "sd" | "cfg" | "me" | "input">): string[] {
  const task = { kind: "gate" as const, owner: d.me, focus: d.input.focus, box: d.input.box };
  return idlePeers(d.sd)
    .map((p) => p.name)
    .filter((n) => acceptSpreadTask(d.cfg, task, n));
}

/** A guard measured on another machine that saw the decisive metric fall: the win did not reproduce there. */
export function agreeInSign(r: GuardResult, decisive: string | undefined, machine: string): GuardResult {
  if (!decisive || r.verdict !== "ok") return r;
  const m = r.metrics.find((x) => x.metric === decisive);
  if (!m || !Number.isFinite(m.gainPct) || m.gainPct >= 0) return r;
  return { ...r, verdict: "regressed", detail: `${r.detail} (the win on ${decisive} was not reproduced on ${machine}: ${fmtPct(m.gainPct)})` };
}

export async function runGuardsSpread(d: SpreadDeps, guards: GuardRegime[]): Promise<{ results: GuardResult[]; placement: Record<string, string> }> {
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = d.now ?? Date.now;
  const stop = () => S.isCancelled(d.sd, d.trial);
  const ordered = orderGuards(guards, d.costs ?? {});
  const spread = d.input.spread ?? "auto";
  const on = d.cfg.trial.spread?.enabled && d.cfg.trial.spread.guards !== false && spread !== "off" && ordered.length > 1;
  const peers = on ? (d.peers ?? (() => spreadPeers(d)))() : [];
  const cap = typeof spread === "number" ? Math.max(0, spread - 1) : peers.length;
  const n = Math.min(peers.length, cap, ordered.length - 1);
  const placement: Record<string, string> = {};
  if (n <= 0) {
    const results = await d.runLocal(ordered, () => false);
    for (const r of results) placement[r.name] = d.me;
    return { results, placement };
  }
  // The cheapest guards stay here (they run first and fail fast); the n most expensive go to the idle machines.
  const local = ordered.slice(0, ordered.length - n);
  const fanned = ordered.slice(ordered.length - n);
  const tasks = fanned.map((g, k) => ({ g, id: `${d.trial}-${k + 1}-${g.name.replace(/[^\w.-]/g, "_")}` }));
  for (const { g, id } of tasks) {
    S.postTask(d.sd, { id, trial: d.trial, kind: "guard", guard: g.name, focus: d.input.focus, box: d.input.box, owner: d.me, ...d.task, postedAt: new Date(now()).toISOString() });
  }
  const results: GuardResult[] = [];
  try {
    for (const r of await d.runLocal(local, stop)) {
      placement[r.name] = d.me;
      results.push(r);
    }
    if (results.some((r) => r.verdict !== "ok")) {
      S.cancelTrial(d.sd, d.trial);
      return { results, placement };
    }
    const pending = new Map(tasks.map((t) => [t.id, t]));
    const waitFrom = now();
    while (pending.size) {
      for (const [id, t] of [...pending]) {
        const st = S.taskState(d.sd, id);
        const remote = st === "done" ? S.taskResult(d.sd, id) : undefined;
        if (remote && remote.result.verdict !== "error") {
          const r = remote;
          const res = agreeInSign({ ...r.result, name: t.g.name, detail: `on ${r.machine}: ${r.result.detail}` }, d.task.decisive, r.machine);
          placement[t.g.name] = r.machine;
          results.push(res);
          pending.delete(id);
          if (res.verdict !== "ok") {
            S.cancelTrial(d.sd, d.trial);
            return { results, placement };
          }
        } else if (remote || st === "queued" || st === "gone" || (st === "running" && now() - waitFrom > (d.maxWaitMin ?? 45) * 60_000)) {
          // Nobody took it, its runner went quiet, or it could not run there (an error on that machine): run it here.
          if (st === "queued" && !S.reclaimTask(d.sd, id, process.pid, d.me)) continue;
          if (st === "running") d.onStall?.(`${d.trial} guard ${t.g.name}: its stage task on another machine ran past ${d.maxWaitMin ?? 45} min after this runner's own guards; running it here`);
          const [r] = await d.runLocal([t.g], stop);
          if (r) {
            placement[t.g.name] = d.me;
            const why = remote ? ` (run here: on ${remote.machine} it failed to run: ${remote.result.detail.slice(0, 160)})` : st === "running" ? " (run here: its task on another machine took too long)" : "";
            results.push({ ...r, detail: `${r.detail}${why}` });
            if (r.verdict !== "ok") {
              S.cancelTrial(d.sd, d.trial);
              return { results, placement };
            }
          }
          pending.delete(id);
        }
      }
      if (pending.size) await sleep(d.pollMs ?? 5000);
    }
    return { results, placement };
  } finally {
    S.cancelTrial(d.sd, d.trial);
    S.clearTrial(d.sd, d.trial, true);
  }
}

/** Run a stage task on this machine: its guard from this machine's guard list (its commands and floors). */
export async function executeTask(
  sd: string,
  t: S.StageTask,
  machine: string,
  guards: GuardRegime[],
  run: (g: GuardRegime, stop: () => boolean) => Promise<GuardResult[]>,
): Promise<S.StageResult> {
  const g = guards.find((x) => x.name === t.guard);
  let result: GuardResult;
  if (!g) result = { name: t.guard, verdict: "error", pairs: 0, metrics: [], detail: `no guard ${t.guard} on ${machine}` };
  else {
    const [r] = await run(g, () => S.isCancelled(sd, t.trial));
    result = r ?? { name: t.guard, verdict: "error", pairs: 0, metrics: [], detail: "the guard produced no result" };
  }
  const out = { id: t.id, trial: t.trial, machine, result, at: new Date().toISOString() };
  S.finishTask(sd, out);
  return out;
}

/**
 * Run a stage task on this runner's machine the way the trial's own runner runs a guard: the same template values and
 * env (the trial's knobs), per-pair seeds when its trial varies them, the CPU-quiet wait for local timed runs.
 */
export async function runTaskHere(o: { cfg: LoomConfig; t: S.StageTask; machine: string; box?: string; probe: Probe; run: Runner; guards: GuardRegime[]; floors: Record<string, number>; sleep?: (ms: number) => Promise<void> }): Promise<S.StageResult> {
  const { cfg, t } = o;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const vars = { label: t.vars.label, src: t.vars.src, hash: t.vars.hash, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir };
  const base = o.box ? commandEnv() : localEnv(cfg);
  const runCommand = async (command: string, target: string, pair?: number) => {
    const seed = t.seeds && pair !== undefined ? { LOOM_PERF_SEED: String(cfg.measure.seedBase + pair) } : {};
    const [prog, args] = shell(fillTemplate(command, { ...vars, pkg: target }));
    const r = await o.run(prog, args, { cwd: cfg.workspace, env: { ...base, ...t.env, ...seed }, timeoutMs: 3_600_000 });
    const j = lastJson(r.stdout);
    if (r.code !== 0 || !j) return { ok: false as const, detail: `guard command produced no metrics: ${tailText(r.stderr || r.stdout, 300)}` };
    return { ok: true as const, metrics: Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")) as Record<string, number> };
  };
  const beforeRun = !o.box && cfg.boxes.some((b) => b.enabled) ? () => waitCpuQuiet(cfg.stateDir, sleep) : undefined;
  return executeTask(cfg.stateDir, t, o.machine, o.guards, (g, stop) =>
    runGuards({ cfg, probe: o.probe, sleep, beforeRun, runPerf: async () => ({ ok: false, detail: "unused" }), runCommand }, { ...cfg, measure: { ...cfg.measure, guards: [g] } }, t.champPkg, t.trialPkg, o.floors, {}, stop),
  );
}

/* ---- phase 2: the speculative gate ---------------------------------------------------------------------------- */

export interface GateRun {
  code: number;
  stdout: string;
  stderr: string;
  /** Where it ran, when not here. */
  machine?: string;
}

/**
 * At perf start: post the trial's gate as a task when an idle machine may run it (trial.spread.gate). Its result is
 * used at the gate stage if it is back; correctness still decides: nothing is kept without a passing gate.
 */
export function postGate(d: Pick<SpreadDeps, "sd" | "cfg" | "trial" | "me" | "input" | "task" | "peers"> & { calibrated?: (m: string) => boolean }): string | undefined {
  const sp = d.cfg.trial.spread;
  if (!sp?.enabled || sp.gate === false || d.input.spread === "off" || !d.cfg.commands.gate) return undefined;
  const peers = (d.peers ?? (() => gatePeers(d)))();
  if (!peers.length) return undefined;
  const id = `${d.trial}-gate`;
  S.postTask(d.sd, { id, trial: d.trial, kind: "gate", guard: "gate", focus: d.input.focus, box: d.input.box, owner: d.me, ...d.task, postedAt: new Date().toISOString() });
  return id;
}

/** At the gate stage: the speculative result if it is back, else wait for a running one (bounded), else run it here. */
export async function awaitGate(sd: string, id: string, runHere: () => Promise<GateRun>, o: { sleep?: (ms: number) => Promise<void>; now?: () => number; pollMs?: number; maxWaitMin?: number; onStall?: (text: string) => void } = {}): Promise<GateRun> {
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const from = now();
  for (;;) {
    const st = S.taskState(sd, id);
    if (st === "done") {
      const r = S.taskResult(sd, id);
      if (r?.gate && r.result.verdict !== "error") return { ...r.gate, machine: r.machine };
      return runHere();
    }
    if (st === "gone" || (st === "queued" && S.dropTask(sd, id))) return runHere();
    if (st === "running" && now() - from > (o.maxWaitMin ?? 30) * 60_000) {
      o.onStall?.(`${id}: the speculative gate on another machine ran past ${o.maxWaitMin ?? 30} min; running it here`);
      return runHere();
    }
    await sleep(o.pollMs ?? 5000);
  }
}

/**
 * Run a gate task here, preemptibly: every 10 s, if a trial this machine may run is queued (it goes first) the gate is
 * killed and the task goes back to the queue; if its trial was cancelled (perf rejected it) it is killed and dropped.
 */
export async function runGateHere(o: {
  cfg: LoomConfig;
  t: S.StageTask;
  machine: string;
  box?: string;
  wantsMachine: () => boolean;
  spawnShell?: (cmd: string, env: Record<string, string>, cwd: string) => { done: Promise<{ code: number; stdout: string; stderr: string }>; kill: () => void };
  pollMs?: number;
}): Promise<"done" | "preempted" | "cancelled"> {
  const { cfg, t } = o;
  const vars = { label: t.vars.label, src: t.vars.src, hash: t.vars.hash, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, pkg: t.trialPkg };
  const env = { ...(o.box ? commandEnv() : localEnv(cfg)), ...t.env };
  const sp = (o.spawnShell ?? ((c, e, w) => spawnShell(c, e, w, cfg.jobs?.memoryMaxGB)))(fillTemplate(cfg.commands.gate!, vars), env, cfg.workspace);
  let outcome: "done" | "preempted" | "cancelled" = "done";
  const timer = setInterval(() => {
    if (S.isCancelled(cfg.stateDir, t.trial)) outcome = "cancelled";
    else if (o.wantsMachine()) outcome = "preempted";
    if (outcome !== "done") sp.kill();
  }, o.pollMs ?? 10_000);
  try {
    const r = await sp.done;
    if (outcome === "preempted") S.requeueTask(cfg.stateDir, t.id);
    else if (outcome === "cancelled") S.finishTask(cfg.stateDir, { id: t.id, trial: t.trial, machine: o.machine, result: { name: "gate", verdict: "error", pairs: 0, metrics: [], detail: "cancelled" }, at: new Date().toISOString() });
    else S.finishTask(cfg.stateDir, { id: t.id, trial: t.trial, machine: o.machine, result: { name: "gate", verdict: "ok", pairs: 0, metrics: [], detail: `exit ${r.code}` }, gate: { code: r.code, stdout: r.stdout.slice(-200_000), stderr: r.stderr.slice(-50_000) }, at: new Date().toISOString() });
    return outcome;
  } finally {
    clearInterval(timer);
  }
}

/** A shell command in its own process group, memory-capped on Linux and tagged so preemption/cancel/exit reaps servers. */
function spawnShell(cmd: string, env: Record<string, string>, cwd: string, memoryMax?: number | string | false) {
  const [prog, args] = shell(cmd);
  const wrapped = wrapMemoryCap(prog, args, { memoryMax });
  const fullEnv = { ...process.env, ...env } as Record<string, string | undefined>;
  const tag = newTag("gate");
  const child = spawn(wrapped.cmd, wrapped.args, {
    cwd,
    env: { ...fullEnv, [TAG_VAR]: tagValue(fullEnv, tag) } as NodeJS.ProcessEnv,
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let killing = false;
  let reaping: Promise<unknown> | undefined;
  child.stdout?.on("data", (b) => (stdout += b));
  child.stderr?.on("data", (b) => (stderr += b));
  child.on("exit", () => {
    if (taggedPids(tag).length && !reaping) reaping = killTagged(tag).catch(() => {});
  });
  const done = new Promise<{ code: number; stdout: string; stderr: string }>((res) =>
    child.on("close", (code) => {
      const finish = () => res({ code: code ?? 1, stdout, stderr });
      if (reaping) void reaping.finally(finish);
      else if (taggedPids(tag).length) void killTagged(tag).catch(() => {}).finally(finish);
      else finish();
    }),
  );
  const kill = () => {
    if (killing) return;
    killing = true;
    try {
      process.kill(-child.pid!, "SIGTERM");
    } catch {
      /* gone */
    }
    setTimeout(() => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        /* gone */
      }
    }, 3000).unref();
    reaping = killTagged(tag, 3000).catch(() => {});
  };
  return { done, kill };
}
