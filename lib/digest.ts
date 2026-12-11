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
import { DEFAULT_DIGEST_WAKE_EVENTS, type LoomConfig } from "./config.ts";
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
  /** Each event's type, in the order of `events` (digest --wait wakes only on some). */
  eventTypes?: string[];
  /** What needs someone (digest --wait wakes when one is new): stall flags, "idle, nothing running", an approval. */
  flags?: string[];
  alive?: boolean;
  champion?: string;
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
  /** Event types that wake digest --wait (supervise.digest.wakeEvents). */
  wakeEvents?: string[];
  /** Where job verdicts (verdict.json, NAME.verdict.json) are looked for, relative to the state directory. */
  verdictDirs?: string[];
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
  const { wakeEvents, verdictDirs, ...th } = cfg.supervise.digest;
  return { tracks: ts, thresholds: { ...th, blockStaleMin: cfg.supervise.blockStaleMin }, wakeEvents, verdictDirs };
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
    eventTypes: fresh.map((e) => e.type),
    flags: [...(idle ? ["idle, nothing running"] : []), ...(block?.on === "approval" ? [`approval: ${block.text.split("\n")[0].slice(0, 120)}`] : []), ...flags],
    alive,
    champion: st.champion?.label ?? "none",
  };
}

export interface MemoEntry {
  line: string;
  eventIndex: number;
  /** The flags at the last look (digest --wait wakes on one that is new). */
  flags?: string[];
  alive?: boolean;
  champion?: string;
  /** The newest verdict file's mtime already reported. */
  verdictMs?: number;
}

export interface DigestMemo {
  [workspace: string]: MemoEntry;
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
    next[d.workspace] = { ...memo[d.workspace], ...entryOf(d) };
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

const entryOf = (d: WorkspaceDigest): MemoEntry => ({ line: d.line, eventIndex: d.eventIndex, flags: d.flags ?? [], alive: d.alive, champion: d.champion });

/** The event types that wake `digest --wait` by default (lib/config.ts DEFAULT_DIGEST_WAKE_EVENTS). */
export const DEFAULT_WAKE_EVENTS = DEFAULT_DIGEST_WAKE_EVENTS;

/** Verdict files (verdict.json, NAME.verdict.json) under `dirs` of a state directory, two levels deep, newer than `sinceMs`. */
export function newVerdicts(stateDir: string, dirs: string[], sinceMs: number): { lines: string[]; maxMs: number } {
  const found: Array<{ file: string; ms: number }> = [];
  const walk = (d: string, depth: number) => {
    let ents: fs.Dirent[] = [];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const f = path.join(d, e.name);
      if (e.isDirectory() && depth > 0) walk(f, depth - 1);
      else if (e.isFile() && (e.name === "verdict.json" || e.name.endsWith(".verdict.json"))) {
        const ms = fs.statSync(f).mtimeMs;
        if (ms > sinceMs) found.push({ file: f, ms });
      }
    }
  };
  for (const d of dirs) walk(path.resolve(stateDir, d), 2);
  found.sort((a, b) => a.ms - b.ms);
  const lines = found.map(({ file }) => {
    let v: any;
    try {
      v = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      return `  verdict ${path.relative(stateDir, file)}: unreadable`;
    }
    // The one line a verdict carries, else its first fields: the overseer reads this instead of grepping logs.
    const said = typeof v?.summary === "string" ? v.summary : typeof v?.line === "string" ? v.line : JSON.stringify(v);
    return `  verdict ${path.relative(stateDir, file)}: ${String(v?.verdict ?? v?.status ?? "")}${v?.verdict ?? v?.status ? " " : ""}${said.split("\n")[0].slice(0, 240)}`;
  });
  return { lines, maxMs: found.length ? found[found.length - 1].ms : sinceMs };
}

/**
 * Why a workspace's look should wake the overseer, against what the waiter saw last (`prev`): a flag it has not seen
 * (a new stall, or one stepping up 1x -> 4x -> 16x, which changes its text), the session going down, a new champion,
 * an event of a waking type, a new verdict file. A workspace seen for the first time wakes only on its flags.
 */
export function wakeReasons(d: WorkspaceDigest, prev: MemoEntry | undefined, wakeEvents: string[], verdicts: string[] = []): string[] {
  const ws = path.basename(d.workspace);
  const seen = new Set(prev?.flags ?? []);
  const out = (d.flags ?? []).filter((f) => !seen.has(f)).map((f) => `${ws}: ${f}`);
  if (prev?.alive && d.alive === false) out.push(`${ws}: session down`);
  if (prev?.champion !== undefined && d.champion !== undefined && prev.champion !== d.champion) out.push(`${ws}: new champion ${d.champion}`);
  const types = [...new Set((d.eventTypes ?? []).filter((t) => wakeEvents.includes(t)))];
  if (types.length) out.push(`${ws}: ${types.join(", ")}`);
  if (verdicts.length) out.push(`${ws}: ${verdicts.length} new verdict${verdicts.length === 1 ? "" : "s"}`);
  return out;
}

/**
 * What a wake prints: the reasons on the first line, then every workspace's line (the context the overseer would
 * otherwise fetch with a second call), the waking events and verdicts in full, and the routine events only counted.
 */
export function formatWake(reasons: string[], ds: Array<WorkspaceDigest & { wake: string[]; verdicts?: string[] }>, extra: string[] = []): string {
  const out = [`wake: ${reasons.join("; ").slice(0, 600)}`];
  for (const d of ds) {
    out.push(d.line);
    const types = d.eventTypes ?? [];
    const routine: Record<string, number> = {};
    d.events.forEach((e, i) => {
      if (d.wake.includes(types[i])) out.push(e);
      else routine[types[i] ?? "?"] = (routine[types[i] ?? "?"] ?? 0) + 1;
    });
    const n = Object.values(routine).reduce((a, b) => a + b, 0);
    if (n) out.push(`  (+${n} routine: ${Object.entries(routine).map(([t, k]) => `${t} ${k}`).join(", ")})`);
    out.push(...(d.verdicts ?? []));
  }
  return [...out, ...extra].join("\n");
}

/** Mail to any of `roles` under `root` sent after `sinceIso`: one line each, and the newest time seen. */
export function newMail(root: string, roles: string[], sinceIso: string): { lines: string[]; newest: string } {
  let newest = sinceIso;
  const lines: string[] = [];
  const all: Array<{ to: string; from: string; text: string; sentAt: string }> = [];
  for (const role of [...new Set(roles)]) {
    const dir = path.join(root, role.replace(/[^\w.-]/g, "_"), "mail");
    let files: string[] = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".json"));
    } catch {
      continue;
    }
    for (const f of files) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
        if (typeof m.sentAt === "string" && m.sentAt > sinceIso) all.push(m);
      } catch {
        // a message being written
      }
    }
  }
  for (const m of all.sort((a, b) => a.sentAt.localeCompare(b.sentAt))) {
    lines.push(`mail ${m.sentAt.slice(5, 16).replace("T", " ")} ${m.from} -> ${m.to}: ${String(m.text).split("\n")[0].slice(0, 300)}`);
    if (m.sentAt > newest) newest = m.sentAt;
  }
  return { lines, newest };
}

/**
 * A waiter's own memo file: `--memo NAME` (no slash) is ~/.cache/loom-harness/digest-NAME.json, a path is itself;
 * none is keyed by the caller's mail role and the mode, so a scheduled `--changed` check and a `--wait` watcher never
 * consume each other's changes (both used digest.json and each saw "no changes" after the other, 2026-12-11).
 */
export function memoPath(cacheDir: string, o: { memo?: string; role?: string; mode: "wait" | "changed" }): string {
  if (o.memo) return o.memo.includes("/") ? o.memo : path.join(cacheDir, `digest-${o.memo.replace(/[^\w.-]/g, "_")}.json`);
  return path.join(cacheDir, `digest-${(o.role || "user").replace(/[^\w.-]/g, "_")}-${o.mode}.json`);
}

/** A project's workspaces: its registered pi agents' folders (lib/agents.ts), then each one's tracks, once each. */
export function projectWorkspaces(entries: Array<{ kind: string; project: string; dir: string }>, project: string, tracksOf: (dir: string) => string[] = () => []): string[] {
  const out: string[] = [];
  const add = (d: string) => {
    const r = path.resolve(d);
    if (!out.includes(r)) out.push(r);
  };
  for (const e of entries.filter((x) => x.kind === "loom-pi" && x.project === project)) {
    add(e.dir);
    for (const t of tracksOf(e.dir)) add(t);
  }
  return out;
}

const fmtSpan = (ms: number) => (ms >= 120 * 60_000 ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / 60_000)} min`);

export interface WaitDigestOptions {
  cfgs: LoomConfig[];
  memoFile: string;
  /** The mail root and the roles whose mail wakes the waiter ("overseer", the overseer's own role). */
  mail?: { root: string; roles: string[] };
  heartbeatMs: number;
  everyMs: number;
  /** Pane states for the DIALOG flag (lib/mux.ts paneStatus); none: no pane is read. */
  paneStatus?: (pane: string) => Promise<{ state: AgentState }>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

/**
 * `loom-pi digest --wait`: block until something needs the overseer (wakeReasons, or mail to it), then print why and
 * the whole picture; after `heartbeatMs` with nothing, one line. The memo is the waiter's own: routine changes are
 * consumed only when it wakes or beats, so the wake shows them counted; the flags are kept current at every look, so a
 * flag that clears and comes back wakes again.
 */
export async function waitDigest(o: WaitDigestOptions): Promise<{ text: string; woke: boolean }> {
  const now = o.now ?? Date.now;
  const t0 = now();
  const memo = readMemo(o.memoFile);
  const opts = new Map(o.cfgs.map((c) => [c.workspace, digestOptions(c)]));
  const dirsOf = (c: LoomConfig) => opts.get(c.workspace)?.verdictDirs ?? ["jobs", "results", "submit"];
  // A workspace this waiter has not seen starts from now: its old events and verdicts are not news, its flags are.
  for (const c of o.cfgs) {
    if (memo[c.workspace]) continue;
    const d = workspaceDigest(c.workspace, c.stateDir, undefined, now(), opts.get(c.workspace));
    memo[c.workspace] = { ...entryOf(d), flags: [], verdictMs: newVerdicts(c.stateDir, dirsOf(c), 0).maxMs };
  }
  const mailKey = o.mail ? `mail:${o.mail.root}` : "";
  if (o.mail && !memo[mailKey]) memo[mailKey] = { line: new Date(t0).toISOString(), eventIndex: 0 };
  writeMemo(o.memoFile, memo);
  const lookAll = async () => {
    const panes = o.paneStatus ? await paneStates(o.cfgs, o.paneStatus, now()) : {};
    return o.cfgs.map((c) => {
      const prev = memo[c.workspace];
      const op = { ...opts.get(c.workspace), pane: panes[c.workspace] };
      const d = workspaceDigest(c.workspace, c.stateDir, prev.eventIndex, now(), op);
      const v = newVerdicts(c.stateDir, dirsOf(c), prev.verdictMs ?? 0);
      const any = c.supervise.digest.wakeOn === "any";
      const wake = any ? [...new Set(d.eventTypes ?? [])] : (op.wakeEvents ?? DEFAULT_WAKE_EVENTS);
      const reasons = any ? (prev.line !== d.line || d.events.length || v.lines.length ? [`${path.basename(c.workspace)}: changed`] : []) : wakeReasons(d, prev, wake, v.lines);
      return { ...d, wake, verdicts: v.lines, verdictMs: v.maxMs, reasons };
    });
  };
  const settle = (ds: Awaited<ReturnType<typeof lookAll>>) => {
    for (const d of ds) memo[d.workspace] = { ...entryOf(d), verdictMs: d.verdictMs };
  };
  let routine = 0;
  const r = await waitForChange(
    async () => {
      const ds = await lookAll();
      const mail = o.mail ? newMail(o.mail.root, o.mail.roles, memo[mailKey].line) : { lines: [], newest: "" };
      const reasons = [...ds.flatMap((d) => d.reasons), ...(mail.lines.length ? [`${mail.lines.length} mail to ${o.mail!.roles.join("/")}`] : [])];
      if (reasons.length) {
        settle(ds);
        if (mail.lines.length) memo[mailKey] = { line: mail.newest, eventIndex: 0 };
        writeMemo(o.memoFile, memo);
        return formatWake(reasons, ds, mail.lines);
      }
      // Nothing to wake for: keep the flags current (a cleared flag re-arms), leave the rest for the wake to count.
      let moved = false;
      for (const d of ds) {
        const m = memo[d.workspace];
        if (JSON.stringify(m.flags ?? []) !== JSON.stringify(d.flags ?? []) || m.alive !== d.alive) {
          memo[d.workspace] = { ...m, flags: d.flags ?? [], alive: d.alive };
          moved = true;
        }
      }
      if (moved) writeMemo(o.memoFile, memo);
      routine = ds.reduce((n, d) => n + d.events.length, 0);
      if (now() - t0 >= o.heartbeatMs) {
        settle(ds);
        writeMemo(o.memoFile, memo);
      }
      return undefined;
    },
    { everyMs: o.everyMs, maxMs: o.heartbeatMs, now, sleep: o.sleep },
  );
  if (r.changed) return { text: r.text, woke: true };
  // waitForChange's last look ran at or after the heartbeat and settled the memo.
  return { text: `nothing actionable in ${fmtSpan(now() - t0)} (${o.cfgs.length} workspace${o.cfgs.length === 1 ? "" : "s"}${routine ? `, ${routine} routine event${routine === 1 ? "" : "s"}` : ""})`, woke: false };
}
