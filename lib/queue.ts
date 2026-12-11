/**
 * The trial queue: submitted trials wait here for the background runner, which runs them one at a time (the GPU
 * is shared, so trials never run concurrently). Plain files, so the session and the runner (separate processes)
 * both see the same state:
 *
 *   queue/<trial>.json     submitted, waiting
 *   running/<trial>.json   taken by the runner (renamed atomically from queue/)
 *   results/<trial>.json   finished: the report, waiting to be delivered to the agent
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { clearTrialActivity, updateState } from "./state.ts";
import type { Frozen, TryInput, TryReport } from "./trial.ts";

export interface QueueItem {
  frozen: Frozen;
  input: TryInput;
  /** Taken before the other queued trials (a superseded win re-measured on the new champion: lib/supersede.ts). */
  front?: string;
}

export interface Delivered {
  trial: string;
  report: Pick<TryReport, "status" | "summary" | "trial">;
  finishedAt: string;
}

const dirs = (stateDir: string) => ({
  queue: path.join(stateDir, "queue"),
  running: path.join(stateDir, "running"),
  results: path.join(stateDir, "results"),
});

const num = (f: string) => Number(/^t(\d+)\.json$/.exec(f)?.[1] ?? Infinity);
const list = (dir: string) => {
  try {
    return fs.readdirSync(dir).filter((f) => /^t\d+\.json$/.test(f)).sort((a, b) => num(a) - num(b));
  } catch {
    return [];
  }
};
const read = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return undefined;
  }
};
const writeAtomic = (file: string, data: unknown) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data));
  fs.renameSync(tmp, file);
};

export function enqueue(stateDir: string, item: QueueItem): void {
  writeAtomic(path.join(dirs(stateDir).queue, `${item.frozen.trial}.json`), item);
}

export function queued(stateDir: string): QueueItem[] {
  const d = dirs(stateDir).queue;
  return list(d).map((f) => read<QueueItem>(path.join(d, f))).filter((x): x is QueueItem => !!x);
}

export function running(stateDir: string): QueueItem[] {
  const d = dirs(stateDir).running;
  return list(d).map((f) => read<QueueItem>(path.join(d, f))).filter((x): x is QueueItem => !!x);
}

/** Take the oldest queued trial for running. The rename makes two runners unable to take the same trial. */
export function takeNext(stateDir: string, owner = process.pid, accept: (item: QueueItem) => boolean = () => true): QueueItem | undefined {
  const { queue, running: run } = dirs(stateDir);
  fs.mkdirSync(run, { recursive: true });
  // Front items (QueueItem.front) first, then by trial number.
  const files = list(queue);
  const front = files.filter((f) => !!read<QueueItem>(path.join(queue, f))?.front);
  for (const f of [...front, ...files.filter((x) => !front.includes(x))]) {
    // A trial placed on other machines (trial.focusBoxes, loom_try box) is left for their runners.
    const queuedItem = read<QueueItem>(path.join(queue, f));
    if (queuedItem && !accept(queuedItem)) continue;
    try {
      fs.renameSync(path.join(queue, f), path.join(run, f));
    } catch {
      continue; // taken by someone else
    }
    // A rename keeps the time it was queued; the watchdog times a trial from when it started running.
    const now = new Date();
    fs.utimesSync(path.join(run, f), now, now);
    // Which runner holds it: recovery leaves a live runner's trials alone (a box runner and the local one share the queue).
    fs.writeFileSync(path.join(run, f.replace(/\.json$/, ".owner")), String(owner));
    const item = read<QueueItem>(path.join(run, f));
    if (item) return item;
  }
  return undefined;
}

export function finish(stateDir: string, trial: string, report: Pick<TryReport, "status" | "summary" | "trial">, now = new Date()): void {
  const { running: run, results } = dirs(stateDir);
  writeAtomic(path.join(results, `${trial}.json`), { trial, report, finishedAt: now.toISOString() } satisfies Delivered);
  fs.rmSync(path.join(run, `${trial}.json`), { force: true });
  fs.rmSync(path.join(run, `${trial}.owner`), { force: true });
}

export function pidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function hasResult(stateDir: string, trial: string): boolean {
  const r = dirs(stateDir).results;
  return fs.existsSync(path.join(r, `${trial}.json`)) || fs.existsSync(path.join(r, `${trial}.json.delivered`));
}

/** Read a running trial's owner PID if an `.owner` file exists. */
export function runningOwnerPid(stateDir: string, trial: string): number | undefined {
  try {
    const pid = Number(fs.readFileSync(path.join(dirs(stateDir).running, `${trial}.owner`), "utf-8").trim());
    return Number.isFinite(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

/** True when `running/<trial>.owner` exists and its PID is no longer alive. */
export function deadRunningOwner(stateDir: string, trial: string, alive: (pid: number) => boolean = pidAlive): boolean {
  const pid = runningOwnerPid(stateDir, trial);
  return pid !== undefined && !alive(pid);
}

function ownerAlive(stateDir: string, trial: string): boolean {
  const pid = runningOwnerPid(stateDir, trial);
  if (pid === undefined || pid === process.pid) return false;
  return pidAlive(pid);
}

/** A runner that died leaves trials in running/: report them as failed so nothing waits forever. A trial whose
 * runner is still alive (the other runner's) is left alone. Also clears stale activity markers for recovered trials. */
export function recoverStale(stateDir: string): string[] {
  const out: string[] = [];
  for (const item of running(stateDir)) {
    if (ownerAlive(stateDir, item.frozen.trial)) continue;
    finish(stateDir, item.frozen.trial, { trial: item.frozen.trial, status: "unmeasured", summary: `${item.frozen.trial} ${item.input.lever}: could not measure: the trial runner stopped before it finished; nothing was kept. Submit it again as is.` });
    out.push(item.frozen.trial);
  }
  if (out.length) {
    updateState(stateDir, (s) => {
      for (const trial of out) clearTrialActivity(s, trial);
    });
  }
  return out;
}

/** Put running trials back at the head of the queue (a pause that stopped them): they run again, never half-counted. */
export function requeueRunning(stateDir: string): string[] {
  const { queue, running: run } = dirs(stateDir);
  const out: string[] = [];
  for (const f of list(run)) {
    fs.mkdirSync(queue, { recursive: true });
    fs.renameSync(path.join(run, f), path.join(queue, f));
    fs.rmSync(path.join(run, f.replace(/\.json$/, ".owner")), { force: true });
    out.push(f.replace(/\.json$/, ""));
  }
  return out;
}

/** Results not yet delivered to the agent; each is returned once. */
/** Finished trials whose results wait for delivery (not taken). */
export function pendingResults(stateDir: string): string[] {
  return list(dirs(stateDir).results).map((f) => f.replace(/\.json$/, ""));
}

export function takeResults(stateDir: string): Delivered[] {
  const { results } = dirs(stateDir);
  const out: Delivered[] = [];
  for (const f of list(results)) {
    const file = path.join(results, f);
    const r = read<Delivered>(file);
    if (!r) continue;
    fs.renameSync(file, `${file}.delivered`);
    out.push(r);
  }
  return out;
}

export const inFlight = (stateDir: string): QueueItem[] => [...running(stateDir), ...queued(stateDir)];

/** Running trials excluding entries that already have a result or whose recorded `.owner` PID is dead. */
export function liveRunning(stateDir: string, alive: (pid: number) => boolean = pidAlive): QueueItem[] {
  return running(stateDir).filter((item) => !hasResult(stateDir, item.frozen.trial) && !deadRunningOwner(stateDir, item.frozen.trial, alive));
}

/** In-flight trials excluding dead-owner running entries and already-concluded trials. */
export function liveInFlight(stateDir: string, alive: (pid: number) => boolean = pidAlive): QueueItem[] {
  return [...liveRunning(stateDir, alive), ...queued(stateDir).filter((item) => !hasResult(stateDir, item.frozen.trial))];
}
