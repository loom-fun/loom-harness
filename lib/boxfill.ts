/**
 * Background fill for an idle box (opus P4 step 3; `boxRun.fill`, default off). When a box's queue has been empty for
 * idleMin (2) minutes, the worker's session process starts the next item of the project's fill list (champion
 * re-measure, profiling sweeps, held-out confirmations of recent keeps) as a box-run job at the lowest place in the
 * queue: priority other and `fill`, behind every other waiter (lib/gpulock.ts). It is preempted at a run boundary: one
 * item is one run, and the next starts only after the queue has been empty for idleMin again.
 *
 * Not lib/autofeed.ts: that one makes loom_try candidates for the trial runner, which the box-run lanes do not use. dualrig
 * sat idle 15 h in 63 gaps of 5 min or more while 258 lane-hours waited on it at other times (opus §1.3).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT, type LoomConfig } from "./config.ts";
import { gpuStatus } from "./gpulock.ts";
import { lockRootFor, workspaceTag } from "./lockroot.ts";
import { runTag } from "./boxrun.ts";

export interface FillItem {
  /** Short name: the job is boxfill-NAME, the lever fill:NAME. */
  name: string;
  box: string;
  cmd: string;
  device?: string;
  timeoutS?: number;
  results?: string[];
}

export interface FillCfg {
  enabled: boolean;
  idleMin: number;
  items: FillItem[];
}

export const FILL_PREFIX = "boxfill-";

/** When each box's queue was first seen empty (this process), to know it has stayed empty idleMin. */
export class FillWatch {
  private emptySince = new Map<string, number>();

  /** The boxes whose queue (holders and waiters, every workspace on this lock root) has been empty idleMin. */
  idleBoxes(stateDir: string, boxes: string[], idleMin: number, now: number): string[] {
    const out: string[] = [];
    for (const b of boxes) {
      const s = gpuStatus(stateDir, b, undefined, now);
      if (s.holders.length || s.waiters.length) {
        this.emptySince.delete(b);
        continue;
      }
      const since = this.emptySince.get(b) ?? now;
      this.emptySince.set(b, since);
      if (now - since >= idleMin * 60_000) out.push(b);
    }
    return out;
  }

  /** Started something there: the box must be seen empty for idleMin again before the next item. */
  reset(box: string): void {
    this.emptySince.delete(box);
  }
}

/** The next item for a box, round robin over that box's items (the place is kept in STATE/boxfill.json). */
export function nextFillItem(stateDir: string, items: FillItem[], box: string): FillItem | undefined {
  const mine = items.filter((i) => i.box === box);
  if (!mine.length) return undefined;
  const f = path.join(stateDir, "boxfill.json");
  let st: Record<string, number> = {};
  try {
    st = JSON.parse(fs.readFileSync(f, "utf-8"));
  } catch {
    // first fill
  }
  const i = (st[box] ?? 0) % mine.length;
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(f, JSON.stringify({ ...st, [box]: i + 1 }));
  return mine[i];
}

/**
 * One claim per box across the workspaces sharing its lock root: the first to take it starts the item; it lapses
 * after `ttlMin` (the fill's run is in the queue by then, so the box is no longer empty).
 */
export function claimFill(stateDir: string, box: string, now: number, ttlMin = 5): boolean {
  const d = path.join(lockRootFor(stateDir), "gpu", box);
  fs.mkdirSync(d, { recursive: true });
  const f = path.join(d, "fill.claim");
  try {
    if (now - Date.parse(JSON.parse(fs.readFileSync(f, "utf-8")).at) > ttlMin * 60_000) fs.rmSync(f, { force: true });
  } catch {
    // no claim, or a broken one: take it
    fs.rmSync(f, { force: true });
  }
  try {
    fs.writeFileSync(f, JSON.stringify({ pid: process.pid, at: new Date(now).toISOString() }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** The box-run request and command for a fill item (as job_start box does for an agent's run). */
export function fillJob(cfg: Pick<LoomConfig, "stateDir" | "workspace">, item: FillItem, now: number): { name: string; cmd: string; reqFile: string } {
  const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const name = `${FILL_PREFIX}${item.name}`.replace(/[^\w.-]/g, "_").slice(0, 64);
  const dir = path.join(cfg.stateDir, "box-run");
  fs.mkdirSync(dir, { recursive: true });
  const tag = runTag(workspaceTag(cfg.workspace), name, now.toString(36));
  const reqFile = path.join(dir, `${tag}.json`);
  const jobs = path.join(cfg.stateDir, "jobs");
  fs.writeFileSync(
    reqFile,
    JSON.stringify({ tag, cmd: item.cmd, priority: "other", fill: true, device: item.device, timeoutS: item.timeoutS, results: item.results, lever: `fill:${item.name}`, stage: "fill", who: `${workspaceTag(cfg.workspace)}/fill`, jobMeta: path.join(jobs, `${name}.meta`), log: path.join(jobs, `${name}.log`) }),
  );
  return { name, reqFile, cmd: `node --disable-warning=ExperimentalWarning ${sq(path.join(HARNESS_ROOT, "scripts", "box-run.mjs"))} ${sq(cfg.workspace)} ${sq(item.box)} ${sq(reqFile)}` };
}

/**
 * One tick: for each box with fill items whose queue has been empty idleMin, no fill job of this workspace running and
 * the claim won, start the next item. Returns the jobs started.
 */
export function fillTick(
  cfg: Pick<LoomConfig, "stateDir" | "workspace" | "boxes"> & { boxRun: { fill: FillCfg } },
  watch: FillWatch,
  start: (name: string, cmd: string) => void,
  running: (prefix: string) => boolean,
  now = Date.now(),
): string[] {
  const f = cfg.boxRun.fill;
  if (!f.enabled || !f.items.length || running(FILL_PREFIX)) return [];
  const boxes = [...new Set(f.items.map((i) => i.box))].filter((b) => cfg.boxes.some((x) => x.name === b && x.enabled && x.safeRun));
  const started: string[] = [];
  for (const box of watch.idleBoxes(cfg.stateDir, boxes, f.idleMin, now)) {
    if (!claimFill(cfg.stateDir, box, now)) continue;
    const item = nextFillItem(cfg.stateDir, f.items, box);
    if (!item) continue;
    const j = fillJob(cfg, item, now);
    start(j.name, j.cmd);
    watch.reset(box);
    started.push(j.name);
    break; // one fill job per workspace at a time
  }
  return started;
}
