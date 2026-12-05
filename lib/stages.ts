// Stage tasks (trial.spread, harness_tasks/trial_spread_20261125.md): independent stages of one trial that other idle
// runners take, next to the trial queue. A task is one guard regime of one trial: its champion and trial arms run on
// the box that takes it, judged on that box's floors. Files under stateDir/stages: queue/<id>.json, running/<id>.json
// (+ .owner: the pid of the runner that took it), done/<id>.json (the result), cancel/<trial> (the owner stops them).
import * as fs from "node:fs";
import * as path from "node:path";
import { pidAlive } from "./queue.ts";
import type { GuardResult } from "./guards.ts";

export interface StageTask {
  id: string;
  trial: string;
  /** guard: one guard regime; gate: the trial's correctness gate, run speculatively while its perf measures. */
  kind: "guard" | "gate";
  /** The guard regime's name, looked up in the executing runner's own guard list (its box's commands and floors). */
  guard: string;
  focus?: string;
  /** The trial's pinned machine (loom_try box), if any: placement rules apply to its tasks too. */
  box?: string;
  /** The machine of the trial's own runner: it never takes its own tasks from the queue (it reclaims them). */
  owner: string;
  champPkg: string;
  trialPkg: string;
  /** The trial's env knobs and template values, as its own runner fills its commands. */
  env: Record<string, string>;
  vars: { label: string; src: string; hash: string };
  /** The metric that decided the trial's win: a guard on another box that measures it must agree in sign. */
  decisive?: string;
  /** Pair i at seed measure.seedBase + i (measure.varySeed for a trial not declared exact), as the owner would. */
  seeds?: boolean;
  postedAt: string;
}

export interface StageResult {
  id: string;
  trial: string;
  machine: string;
  result: GuardResult;
  /** A gate task's run: its exit code and output, judged by the owner as if it had run the gate itself. */
  gate?: { code: number; stdout: string; stderr: string };
  at: string;
}

/** A running task goes back to the queue (its runner was preempted by a trial, or stopped). */
export function requeueTask(sd: string, id: string): void {
  const { queue, running } = dirs(sd);
  try {
    fs.renameSync(path.join(running, `${id}.json`), path.join(queue, `${id}.json`));
  } catch {
    // gone already
  }
  fs.rmSync(path.join(running, `${id}.owner`), { force: true });
}

/** The owner drops a task nobody started (it will run the stage itself). */
export function dropTask(sd: string, id: string): boolean {
  try {
    fs.rmSync(path.join(dirs(sd).queue, `${id}.json`));
    return true;
  } catch {
    return false;
  }
}

const dirs = (sd: string) => {
  const root = path.join(sd, "stages");
  return { queue: path.join(root, "queue"), running: path.join(root, "running"), done: path.join(root, "done"), cancel: path.join(root, "cancel") };
};
const writeAtomic = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
};
const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8")) as T;
  } catch {
    return undefined;
  }
};
const list = (dir: string) => {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch {
    return [];
  }
};

export function postTask(sd: string, t: StageTask): void {
  writeAtomic(path.join(dirs(sd).queue, `${t.id}.json`), t);
}

export function queuedTasks(sd: string): StageTask[] {
  const d = dirs(sd).queue;
  return list(d).map((f) => read<StageTask>(path.join(d, f))).filter((x): x is StageTask => !!x);
}

function claim(sd: string, id: string, pid: number, machine?: string): StageTask | undefined {
  const { queue, running } = dirs(sd);
  fs.mkdirSync(running, { recursive: true });
  try {
    fs.renameSync(path.join(queue, `${id}.json`), path.join(running, `${id}.json`));
  } catch {
    return undefined; // taken by someone else
  }
  fs.writeFileSync(path.join(running, `${id}.owner`), JSON.stringify({ pid, machine, since: new Date().toISOString() }));
  return read<StageTask>(path.join(running, `${id}.json`));
}

/** Take the first queued task this runner may run (accept), unless its trial was cancelled. */
export function takeTask(sd: string, accept: (t: StageTask) => boolean, pid = process.pid, machine?: string): StageTask | undefined {
  for (const t of queuedTasks(sd)) {
    if (isCancelled(sd, t.trial) || !accept(t)) continue;
    const got = claim(sd, t.id, pid, machine);
    if (got) return got;
  }
  return undefined;
}

/** The owner takes back a task nobody started (it runs it itself). */
export function reclaimTask(sd: string, id: string, pid = process.pid, machine?: string): StageTask | undefined {
  return claim(sd, id, pid, machine);
}

export function finishTask(sd: string, r: StageResult): void {
  const { running, done } = dirs(sd);
  writeAtomic(path.join(done, `${r.id}.json`), r);
  fs.rmSync(path.join(running, `${r.id}.json`), { force: true });
  fs.rmSync(path.join(running, `${r.id}.owner`), { force: true });
}

export function taskState(sd: string, id: string): "queued" | "running" | "done" | "gone" {
  const d = dirs(sd);
  if (fs.existsSync(path.join(d.done, `${id}.json`))) return "done";
  if (fs.existsSync(path.join(d.running, `${id}.json`))) return "running";
  if (fs.existsSync(path.join(d.queue, `${id}.json`))) return "queued";
  return "gone";
}

export function taskResult(sd: string, id: string): StageResult | undefined {
  return read<StageResult>(path.join(dirs(sd).done, `${id}.json`));
}

/** Who runs a running task: its runner's pid, machine and start. */
export function taskHolderInfo(sd: string, id: string): { pid?: number; machine?: string; since?: string } {
  const raw = fs.readFileSync(path.join(dirs(sd).running, `${id}.owner`), "utf-8").trim();
  try {
    const j = JSON.parse(raw);
    return typeof j === "number" ? { pid: j } : j;
  } catch {
    return {};
  }
}

/** The runner pid that holds a running task. */
export function taskHolder(sd: string, id: string): number | undefined {
  const n = Number(taskHolderInfo(sd, id).pid);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Status lines: each trial's stage tasks, where they run and for how long ("t96 guards: long@rig3 12 min, c4 queued"). */
export function stageLines(sd: string, now = Date.now(), opts?: { alive?: (pid: number) => boolean; concluded?: Set<string> }): string[] {
  const alive = opts?.alive ?? pidAlive;
  const concluded = opts?.concluded;
  const d = dirs(sd);
  const by = new Map<string, string[]>();
  for (const t of queuedTasks(sd)) {
    if (concluded?.has(t.trial)) continue;
    (by.get(t.trial) ?? by.set(t.trial, []).get(t.trial)!).push(`${t.kind === "gate" ? "gate" : t.guard} queued`);
  }
  for (const f of list(d.running)) {
    const t = read<StageTask>(path.join(d.running, f));
    if (!t || concluded?.has(t.trial)) continue;
    let h: { pid?: number; machine?: string; since?: string } = {};
    try {
      h = taskHolderInfo(sd, t.id);
    } catch {
      // being written
    }
    const pid = Number(h.pid);
    if (Number.isFinite(pid) && pid > 0 && !alive(pid)) continue;
    const mins = h.since ? ` ${Math.round((now - Date.parse(h.since)) / 60_000)} min` : "";
    (by.get(t.trial) ?? by.set(t.trial, []).get(t.trial)!).push(`${t.kind === "gate" ? "gate" : t.guard}@${h.machine ?? "?"}${mins}`);
  }
  return [...by].map(([trial, xs]) => `stage tasks of ${trial}: ${xs.join(", ")}`);
}

export function cancelTrial(sd: string, trial: string): void {
  writeAtomic(path.join(dirs(sd).cancel, `${trial}.json`), { at: new Date().toISOString() });
}

export function isCancelled(sd: string, trial: string): boolean {
  return fs.existsSync(path.join(dirs(sd).cancel, `${trial}.json`));
}

/**
 * Remove every file of a trial's tasks (after its owner has collected them, or when it is gone). keepCancel leaves the
 * cancel marker, so a runner still measuring one of its guards stops at its next pair.
 */
export function clearTrial(sd: string, trial: string, keepCancel = false): void {
  const d = dirs(sd);
  for (const dir of [d.queue, d.running, d.done]) {
    for (const f of list(dir)) {
      if (read<{ trial?: string }>(path.join(dir, f))?.trial !== trial) continue;
      fs.rmSync(path.join(dir, f), { force: true });
      fs.rmSync(path.join(dir, f.replace(/\.json$/, ".owner")), { force: true });
    }
  }
  if (!keepCancel) fs.rmSync(path.join(d.cancel, `${trial}.json`), { force: true });
}

/**
 * Crash safety: a running task whose runner died goes back to the queue (once; a task that already went back is left
 * for its owner to reclaim), and every task of a trial that is no longer in flight is removed.
 */
export function recoverTasks(sd: string, inFlight: Set<string>, alive: (pid: number) => boolean): string[] {
  const d = dirs(sd);
  const out: string[] = [];
  for (const f of list(d.cancel)) {
    const trial = f.replace(/\.json$/, "");
    if (!inFlight.has(trial)) fs.rmSync(path.join(d.cancel, f), { force: true });
  }
  for (const dir of [d.queue, d.running, d.done]) {
    for (const f of list(dir)) {
      const t = read<{ trial?: string }>(path.join(dir, f));
      if (t?.trial && !inFlight.has(t.trial)) {
        clearTrial(sd, t.trial);
        out.push(`removed tasks of ${t.trial} (not in flight)`);
      }
    }
  }
  for (const f of list(d.running)) {
    const id = f.replace(/\.json$/, "");
    let pid: number | undefined;
    try {
      pid = taskHolder(sd, id);
    } catch {
      pid = undefined;
    }
    if (pid && alive(pid)) continue;
    fs.mkdirSync(d.queue, { recursive: true });
    fs.renameSync(path.join(d.running, f), path.join(d.queue, f));
    fs.rmSync(path.join(d.running, `${id}.owner`), { force: true });
    out.push(`requeued ${id} (its runner is gone)`);
  }
  return out;
}
