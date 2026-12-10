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
import { readEvents } from "./events.ts";
import { pending } from "./inbox.ts";
import { JobStore } from "./jobs.ts";
import { readPause, sessionAlive } from "./pause.ts";
import { queued, running } from "./queue.ts";
import { readState } from "./state.ts";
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
 * The digest of one workspace, given its state directory and the event index the previous digest stopped at (none:
 * the first look, which shows the last 5 events).
 */
export function workspaceDigest(workspace: string, stateDir: string, fromEvent?: number, now = Date.now()): WorkspaceDigest {
  const st = readState(stateDir);
  const jobs = new JobStore(path.join(stateDir, "jobs"))
    .list()
    .filter((j) => j.state === "running" && !j.name.startsWith("loom-trials") && !j.name.startsWith("supervise-") && !j.name.startsWith("autorelease-"))
    .map((j) => j.name)
    .sort();
  const pause = readPause(stateDir);
  const item = activeItem(items(stateDir));
  const evs = readEvents(stateDir);
  const fresh = fromEvent === undefined ? evs.slice(-5) : evs.filter((e) => e.index >= fromEvent);
  const parts = [
    sessionAlive(stateDir, now, workspace) ? "session up" : "session down",
    ...(pause ? [`paused (${pause.phase})`] : []),
    `champion ${st.champion?.label ?? "none"}`,
    `item ${item ? `${item.id} ${item.title.slice(0, 60)}` : "none"}`,
    `trials ${running(stateDir).map((q) => q.frozen.trial).join(",") || "-"} running, ${queued(stateDir).length} queued`,
    `jobs ${jobs.join(",") || "-"}`,
    ...(pending(stateDir).length ? [`inbox ${pending(stateDir).length} waiting`] : []),
    ...(readBlock(stateDir) ? [formatBlock(readBlock(stateDir)!)] : []),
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
export async function waitForChange(look: () => string | undefined, o: { everyMs: number; maxMs: number; now?: () => number; sleep?: (ms: number) => Promise<void> }): Promise<{ text: string; changed: boolean }> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const t0 = now();
  for (;;) {
    const text = look();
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
