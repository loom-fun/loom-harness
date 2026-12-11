/**
 * The box-run record (opus P9, P4 step 1): one row per box-run in .loom-distro/box-runs.jsonl, written by
 * scripts/box-run.mjs when the run ends, and the per-box usage it adds up to (`loom-pi gpu usage`).
 *
 * Since 11-30 no lane wrote a harness trial row: stage, GPU seconds, lock wait and verdict lived only in prose, so
 * every number about idle GPUs and wasted trials was a reconstruction. A box-run knows all of them. Its own file, not
 * experiments.jsonl: that ledger's rows are trials and notes keyed by the trial runner's schema (lib/ledger.ts), and a
 * run is not a trial; a lever note (loom_note kind lever) links to runs by the same `lever` name.
 *
 * Phases: box-run stamps queued, acquired and released itself; a run marks its own with a line
 * `LOOM_PHASE NAME [EPOCH_S|ISO]` (server-ready, measure-start, measure-end; e.g. `echo "LOOM_PHASE server-ready
 * $(date +%s)"`). A marker without a time is listed in `marked` but not timed (the log is read when the run ends).
 */

import * as fs from "node:fs";
import * as path from "node:path";

// stage, check, build and bench: loom_submit's recipe steps (docs/submit.md).
export const STAGES = ["screen", "gate", "guard", "profile", "release", "fill", "stage", "check", "build", "bench", "other"] as const;
export type Stage = (typeof STAGES)[number];

export interface BoxRunRow {
  ts: string;
  tag: string;
  box: string;
  /** The devices it held (boxes[].devices); absent: the whole box. */
  devices?: string[];
  who: string;
  lever?: string;
  stage: Stage;
  priority: string;
  exit: number;
  verdict: string;
  /** ISO times: queued, acquired, released, and the run's own markers (server-ready, measure-start, measure-end). */
  phases: Record<string, string>;
  /** Markers the run printed without a time. */
  marked?: string[];
  /** Seconds in the queue, and holding the lock (the GPU time it cost). */
  waitS: number;
  gpuS: number;
  /** Result files (globs on the box) and the job log, where the numbers are. */
  results?: string[];
  log?: string;
  /** A screen that stopped the run: its bound and the bar (lib/screen.ts). */
  screen?: { verdict: "pass" | "reject"; bestUpperPct: number; barPct: number; pairs: number };
}

export const boxRunsFile = (stateDir: string) => path.join(stateDir, "box-runs.jsonl");

export function appendBoxRun(stateDir: string, row: BoxRunRow): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(boxRunsFile(stateDir), `${JSON.stringify(row)}\n`);
}

export function readBoxRuns(stateDir: string): BoxRunRow[] {
  let text = "";
  try {
    text = fs.readFileSync(boxRunsFile(stateDir), "utf-8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((l) => {
    try {
      return l.trim() ? [JSON.parse(l) as BoxRunRow] : [];
    } catch {
      return [];
    }
  });
}

/** The run's own phase markers in its output: timed ones as ISO, untimed names apart. */
export function phaseMarkers(out: string): { phases: Record<string, string>; marked: string[] } {
  const phases: Record<string, string> = {};
  const marked: string[] = [];
  for (const m of out.matchAll(/^LOOM_PHASE ([\w.-]+)(?:[ \t]+(\S+))?[ \t]*$/gm)) {
    const [, name, at] = m;
    const t = at === undefined ? NaN : /^\d+(?:\.\d+)?$/.test(at) ? Number(at) * 1000 : Date.parse(at);
    if (Number.isFinite(t)) phases[name] = new Date(t).toISOString();
    else if (!marked.includes(name)) marked.push(name);
  }
  return { phases, marked };
}

type Span = [number, number];
/** Total length of the union of spans, clipped to [from, to]. */
function unionMs(spans: Span[], from: number, to: number): number {
  const s = spans.map(([a, b]): Span => [Math.max(a, from), Math.min(b, to)]).filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0]);
  let total = 0;
  let cur: Span | undefined;
  for (const sp of s) {
    if (cur && sp[0] <= cur[1]) cur[1] = Math.max(cur[1], sp[1]);
    else {
      if (cur) total += cur[1] - cur[0];
      cur = [...sp];
    }
  }
  return total + (cur ? cur[1] - cur[0] : 0);
}

export interface BoxUsage {
  box: string;
  runs: number;
  failed: number;
  /** Share of the window some run held the box (any device). */
  busyPct: number;
  waitH: number;
  holdH: number;
  /** Minutes of the window with no run held or queued: nobody had work ready. */
  emptyMin: number;
  /** Lock hold before the run said it was ready to measure (server boot, load, warm-up), where marked. */
  bootH: number;
}

/** Per box over [from, to]: busy %, wait and hold hours, empty-queue minutes (rows from any number of workspaces). */
export function boxUsage(rows: BoxRunRow[], from: number, to: number): BoxUsage[] {
  const by = new Map<string, BoxRunRow[]>();
  for (const r of rows) {
    const rel = Date.parse(r.phases.released ?? r.ts);
    const q = Date.parse(r.phases.queued ?? r.ts);
    if (rel < from || q > to) continue;
    by.set(r.box, [...(by.get(r.box) ?? []), r]);
  }
  const win = Math.max(1, to - from);
  return [...by.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([box, rs]) => {
    const held: Span[] = [];
    const busy: Span[] = [];
    let waitS = 0;
    let holdS = 0;
    let bootS = 0;
    for (const r of rs) {
      const q = Date.parse(r.phases.queued ?? r.ts);
      const a = r.phases.acquired ? Date.parse(r.phases.acquired) : undefined;
      const rel = Date.parse(r.phases.released ?? r.ts);
      if (a !== undefined) held.push([a, rel]);
      busy.push([q, rel]);
      waitS += r.waitS;
      holdS += r.gpuS;
      const ready = r.phases["server-ready"] ?? r.phases["measure-start"];
      if (a !== undefined && ready) bootS += Math.max(0, (Date.parse(ready) - a) / 1000);
    }
    const h = (s: number) => Math.round((s / 3600) * 100) / 100;
    return {
      box,
      runs: rs.length,
      failed: rs.filter((r) => r.exit !== 0).length,
      busyPct: Math.round((unionMs(held, from, to) / win) * 1000) / 10,
      waitH: h(waitS),
      holdH: h(holdS),
      emptyMin: Math.round((win - unionMs(busy, from, to)) / 60_000),
      bootH: h(bootS),
    };
  });
}

export function formatBoxUsage(us: BoxUsage[], hours: number): string[] {
  if (!us.length) return [`no box runs in the last ${hours} h (box-runs.jsonl)`];
  return [
    `box usage, last ${hours} h (box-runs.jsonl):`,
    ...us.map((u) => `  ${u.box}: busy ${u.busyPct}%, ${u.runs} runs (${u.failed} failed), wait ${u.waitH} h / hold ${u.holdH} h${u.holdH > 0 ? ` (${Math.round((u.waitH / u.holdH) * 10) / 10}x)` : ""}, empty queue ${u.emptyMin} min${u.bootH > 0 ? `, boot before ready ${u.bootH} h` : ""}`),
  ];
}
