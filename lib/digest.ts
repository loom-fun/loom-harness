/**
 * What changed across workspaces since the last look, for an overseer's scheduled check (`loom-pi digest --changed`).
 *
 * The Claude overseer's 5- and 10-minute checks were a quarter of its cache reads in the week of 2026-11-29: about 3.5
 * requests each at a ~540k context, mostly to learn that nothing had changed (docs/cost-analysis-2026-12.md). One
 * line per workspace from the harness's own files, and the events raised since the previous digest, lets a check that
 * finds nothing end after one call. The line holds no clock readings, so an unchanged workspace prints the same line.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { formatBlock, readBlock } from "./block.ts";
import type { LoomConfig } from "./config.ts";
import { readEvents } from "./events.ts";
import type { AgentState } from "./mux.ts";
import { pending } from "./inbox.ts";
import { JobStore, jobMedianS } from "./jobs.ts";
import { readBeat, readPause, sessionAlive } from "./pause.ts";
import { inFlight, queued, running } from "./queue.ts";
import { readState } from "./state.ts";
import { tracks, workerJobs } from "./tracks.ts";
import { activeItem, items } from "./workqueue.ts";

export interface WorkspaceDigest {
  workspace: string;
  line: string;
  /** Events raised since the previous digest of this workspace, one line each. */
  events: string[];
  /** The events file's length, where the next digest starts. */
  eventIndex: number;
}

/**
 * Stall thresholds, in minutes (0: off). Each flag names the threshold it crossed, never the elapsed time, so the line
 * moves only when a threshold is crossed: a healthy fleet prints the same line, and `digest --wait` sleeps through it.
 * Every flag steps up at 4x and 16x its threshold (30m, 2h, 8h), so a stall that goes on is reported again, rarely.
 */
export interface DigestThresholds {
  /** A job running longer than max(jobOverdueFactor x the median of its earlier runs, jobOverdueMin). */
  jobOverdueMin: number;
  jobOverdueFactor: number;
  /** A loom_block this old. */
  blockStaleMin: number;
  /** The agent idle this long with nothing running, not paused or blocked: "idle, nothing running" (a wake-up). */
  idleWakeMin: number;
  /** ... and this long: IDLE-NO-WORK. */
  idleMin: number;
  /** One tool call running this long. */
  toolMin: number;
}

export const DEFAULT_THRESHOLDS: DigestThresholds = { jobOverdueMin: 30, jobOverdueFactor: 2, blockStaleMin: 30, idleWakeMin: 2, idleMin: 15, toolMin: 15 };

export interface DigestOptions {
  /** A main's tracks (lib/tracks.ts): their running jobs count as the workspace's. */
  tracks?: Array<{ name: string; stateDir: string }>;
  thresholds?: Partial<DigestThresholds>;
  /** The state of the session's pane (lib/mux.ts paneStatus, via paneStates): blocked is a dialog nobody away can answer. */
  pane?: AgentState;
}

/**
 * The pane state of each workspace whose live session said which pane it is in (its heartbeat), by `status` (lib/mux.ts
 * paneStatus; injected, so the digest needs no herdr or tmux to run). A pane that cannot be read has no state.
 */
export async function paneStates(ws: Array<{ workspace: string; stateDir: string }>, status: (pane: string) => Promise<{ state: AgentState }>, now = Date.now()): Promise<Record<string, AgentState | undefined>> {
  const out: Record<string, AgentState | undefined> = {};
  await Promise.all(
    ws.map(async (w) => {
      const pane = sessionAlive(w.stateDir, now) ? readBeat(w.stateDir)?.pane : undefined;
      if (pane) out[w.workspace] = await status(pane).then((r) => r.state, () => undefined);
    }),
  );
  return out;
}

/** The digest options for a workspace's config: its tracks and its thresholds (supervise.digest, blockStaleMin). */
export function digestOptions(cfg: LoomConfig): DigestOptions {
  let ts: DigestOptions["tracks"] = [];
  try {
    ts = tracks(cfg).map((t) => ({ name: t.name, stateDir: t.cfg.stateDir }));
  } catch {
    // a track whose config does not load: its jobs are not seen
  }
  return { tracks: ts, thresholds: { ...cfg.supervise.digest, blockStaleMin: cfg.supervise.blockStaleMin } };
}

const fmtMin = (m: number) => (m >= 120 ? `${Math.round(m / 60)}h` : `${Math.round(m)}m`);

/** The highest of threshold, 4x and 16x that `ms` has reached, as ">30m"; undefined below the threshold (or when off). */
export function bucket(ms: number, thresholdMin: number): string | undefined {
  if (!(thresholdMin > 0) || ms < thresholdMin * 60_000) return undefined;
  const k = ms >= 16 * thresholdMin * 60_000 ? 16 : ms >= 4 * thresholdMin * 60_000 ? 4 : 1;
  return `>${fmtMin(k * thresholdMin)}`;
}

/** A store's running worker jobs, named (with the track's prefix), with an OVERDUE flag when past its limit. */
function jobsOf(dir: string, prefix: string, now: number, t: DigestThresholds): Array<{ name: string; flag?: string }> {
  const store = new JobStore(dir, () => now);
  const all = store.list();
  return workerJobs(store).map((j) => {
    const med = jobMedianS(dir, all, j);
    const limit = Math.max(med !== undefined ? (t.jobOverdueFactor * med) / 60 : 0, t.jobOverdueMin);
    const b = t.jobOverdueMin > 0 ? bucket(now - Date.parse(j.startedAt), limit) : undefined;
    return { name: `${prefix}${j.name}`, ...(b ? { flag: `OVERDUE job ${prefix}${j.name} (${b})` } : {}) };
  });
}

/**
 * The digest of one workspace, given its state directory and the event index the previous digest stopped at (none:
 * the first look, which shows the last 5 events). With a main's tracks, their jobs too (a main's line said "jobs -"
 * while its tracks ran). Stall flags (DigestThresholds) are appended once their thresholds are crossed.
 */
export function workspaceDigest(workspace: string, stateDir: string, fromEvent?: number, now = Date.now(), o: DigestOptions = {}): WorkspaceDigest {
  const t: DigestThresholds = { ...DEFAULT_THRESHOLDS, ...(o.thresholds ?? {}) };
  const st = readState(stateDir);
  const js = [...jobsOf(path.join(stateDir, "jobs"), "", now, t), ...(o.tracks ?? []).flatMap((tr) => jobsOf(path.join(tr.stateDir, "jobs"), `${tr.name}/`, now, t))].sort((a, b) => a.name.localeCompare(b.name));
  const pause = readPause(stateDir);
  const item = activeItem(items(stateDir));
  const evs = readEvents(stateDir);
  const fresh = fromEvent === undefined ? evs.slice(-5) : evs.filter((e) => e.index >= fromEvent);
  const block = readBlock(stateDir);
  const alive = sessionAlive(stateDir, now, workspace);
  const beat = alive ? readBeat(stateDir) : undefined;
  const flags: string[] = js.flatMap((j) => (j.flag ? [j.flag] : []));
  const blockAge = block && block.on !== "approval" ? bucket(now - Date.parse(block.since), t.blockStaleMin) : undefined;
  if (blockAge) flags.push(`STALE-BLOCK (${blockAge})`);
  // Idle with nothing that will wake it: no job (its own or a track's), no trial, no block, no pause.
  const idleFor = beat?.idleSince !== undefined && !js.length && !inFlight(stateDir).length && !block && !pause ? now - beat.idleSince : undefined;
  const idle = idleFor !== undefined && t.idleWakeMin > 0 && idleFor >= t.idleWakeMin * 60_000;
  const idleAge = idleFor !== undefined ? bucket(idleFor, t.idleMin) : undefined;
  if (idleAge) flags.push(`IDLE-NO-WORK (${idleAge})`);
  const toolAge = beat?.tool ? bucket(now - beat.tool.since, t.toolMin) : undefined;
  if (o.pane === "blocked") flags.push("DIALOG (the pane waits on a decision)");
  if (toolAge) flags.push(`STUCK-TOOL ${beat!.tool!.what.split("\n")[0].slice(0, 80)} (${toolAge})`);
  const parts = [
    alive ? "session up" : "session down",
    ...(idle ? ["idle, nothing running"] : []),
    ...(pause ? [`paused (${pause.phase})`] : []),
    `champion ${st.champion?.label ?? "none"}`,
    `item ${item ? `${item.id} ${item.title.slice(0, 60)}` : "none"}`,
    `trials ${running(stateDir).map((q) => q.frozen.trial).join(",") || "-"} running, ${queued(stateDir).length} queued`,
    `jobs ${js.map((j) => j.name).join(",") || "-"}`,
    ...(pending(stateDir).length ? [`inbox ${pending(stateDir).length} waiting`] : []),
    ...(block ? [formatBlock(block)] : []),
    ...flags,
  ];
  return {
    workspace,
    line: `${path.basename(workspace)}: ${parts.join("; ")}`,
    events: fresh.map((e) => `  ${e.ts.slice(11, 16)} ${e.type}: ${e.text.split("\n")[0].slice(0, 200)}`),
    eventIndex: evs.length ? Math.max(...evs.map((e) => e.index)) + 1 : (fromEvent ?? 0),
  };
}

export interface DigestMemo {
  [workspace: string]: { line: string; eventIndex: number };
}

export function readMemo(file: string): DigestMemo {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return {};
  }
}

export function writeMemo(file: string, memo: DigestMemo): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(memo, null, 1));
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * The report: every workspace's line, or with `changed` only those whose line moved or that raised events, and one
 * closing line saying how many were unchanged ("no changes" when none moved). Returns the new memo too.
 */
export function formatDigest(ds: WorkspaceDigest[], memo: DigestMemo, changed: boolean): { text: string; memo: DigestMemo } {
  const out: string[] = [];
  const next: DigestMemo = { ...memo };
  let same = 0;
  for (const d of ds) {
    const moved = memo[d.workspace]?.line !== d.line || d.events.length > 0;
    next[d.workspace] = { line: d.line, eventIndex: d.eventIndex };
    if (changed && !moved) {
      same++;
      continue;
    }
    out.push(d.line, ...d.events);
  }
  if (changed) out.push(out.length ? `(${same} workspace${same === 1 ? "" : "s"} unchanged)` : `no changes in ${ds.length} workspace${ds.length === 1 ? "" : "s"}`);
  return { text: out.join("\n"), memo: next };
}

/**
 * Block until a look finds something, or `maxMs` passes (a heartbeat), with no model involved: `loom-pi digest --wait`.
 * An overseer runs it as a background command and is woken only when it ends. Its scheduled checks were still a model
 * turn each at a 440-860k context, and 80% of them found nothing to do (2026-12-06..10: 699 checks).
 * `look` returns undefined when nothing moved.
 */
export async function waitForChange(look: () => string | undefined | Promise<string | undefined>, o: { everyMs: number; maxMs: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<{ text: string; changed: boolean }> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  for (;;) {
    const text = await look();
    if (text !== undefined) return { text, changed: true };
    if (now() - t0 >= o.maxMs) return { text: `no changes in ${Math.round((now() - t0) / 60_000)} min (heartbeat)`, changed: false };
    await sleep(Math.min(o.everyMs, Math.max(0, o.maxMs - (now() - t0))));
  }
}

/** Posts (lib/mail.ts posts.jsonl) to `role` after line `from`: the new lines and the file's length. */
export function newPosts(postsFile: string, role: string, from: number): { lines: string[]; index: number } {
  let all: string[] = [];
  try {
    all = fs.readFileSync(postsFile, "utf-8").split("\n").filter(Boolean);
  } catch {
    return { lines: [], index: from };
  }
  const lines = all.slice(from).flatMap((l) => {
    try {
      const p = JSON.parse(l);
      return p.to?.includes(role) ? [`post ${String(p.ts).slice(5, 16).replace("T", " ")} [${p.kind}] ${p.from}: ${String(p.text).split("\n")[0].slice(0, 300)}`] : [];
    } catch {
      return [];
    }
  });
  return { lines, index: all.length };
}
