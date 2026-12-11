/**
 * Never park: a lane whose run ends with nothing queued, nothing running and nothing it waits on takes its next goal
 * from the harness instead of "standing by" (483 of 1,393 nothing-pending final messages, 2026-11-30..12-10; out-of-work
 * idle was 58 of the 101 herdr-era idle hours and 38.5 blocked hours; "next assignment from the overseer" was the
 * largest wake cause of idle lanes, 209). In order (supervise.neverPark):
 *   a. the project backlog: the workspace queue (decideEnd already continues it), then BACKLOG.md, written ahead of
 *      time by the user or an overseer; an item is claimed by one lane and added to its queue;
 *   b. the top hot spot of the latest profile (lib/opportunity.ts), once per champion and hot spot;
 *   c. a held-out re-measure of the champion, once per champion (off by default: it spends GPU time on a measurement
 *      nobody asked for);
 *   d. only then the idle event, for the overseer.
 * lib/autofeed.ts is the runner-side counterpart (trial candidates for an idle GPU); this one gives the agent a goal.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Ledger } from "./ledger.ts";
import { opportunityMap } from "./opportunity.ts";
import { readState } from "./state.ts";
import { type WorkItem, addItem } from "./workqueue.ts";

export interface BacklogItem {
  text: string;
  /** Stable id of the item's text: its claim's name. */
  id: string;
  /** `@name` at the start: only the lane (workspace name or mail role) of that name takes it. */
  for?: string;
}

/** The backlog file for a workspace: supervise.neverPark.backlogFile, relative to the workspace. */
export const backlogFile = (cfg: LoomConfig) => path.resolve(cfg.workspace, cfg.supervise.neverPark.backlogFile);

/**
 * Open items of a backlog file: list lines (`- text`, `* text`, `- [ ] text`), not checked ones (`- [x]`). A line may
 * start with `@lane` to say which lane takes it.
 */
export function readBacklog(file: string): BacklogItem[] {
  let raw = "";
  try {
    raw = fs.readFileSync(file, "utf-8");
  } catch {
    return [];
  }
  return raw.split("\n").flatMap((line) => {
    const m = /^\s*[-*]\s+(?:\[( |x|X)\]\s+)?(.+?)\s*$/.exec(line);
    if (!m || (m[1] && m[1] !== " ")) return [];
    const t = /^@([\w.-]+)\s+(.+)$/.exec(m[2]);
    const text = t ? t[2] : m[2];
    return [{ text, id: crypto.createHash("sha1").update(text).digest("hex").slice(0, 12), ...(t ? { for: t[1] } : {}) }];
  });
}

/** Claims live beside the backlog, one file per item, so lanes sharing a project backlog never take the same item. */
const claimFile = (file: string, id: string) => path.join(path.dirname(file), ".loom-backlog", `${path.basename(file)}-${id}.claim`);

/** The first item no lane has claimed that this lane may take (`names`: its workspace name and mail role). */
export function peekBacklog(file: string, names: string[]): BacklogItem | undefined {
  return readBacklog(file).find((it) => (!it.for || names.includes(it.for)) && !fs.existsSync(claimFile(file, it.id)));
}

/** Claim an item for `who` (atomic: false when another lane got it first). */
export function claimBacklog(file: string, it: BacklogItem, who: string, now = new Date()): boolean {
  const f = claimFile(file, it.id);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  try {
    fs.writeFileSync(f, JSON.stringify({ by: who, at: now.toISOString(), text: it.text }), { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** Take the next backlog item for this lane into its queue: the queue item, or none. */
export function takeBacklog(cfg: LoomConfig, names: string[], now = new Date()): WorkItem | undefined {
  const file = backlogFile(cfg);
  for (let it = peekBacklog(file, names); it; it = peekBacklog(file, names)) {
    if (claimBacklog(file, it, cfg.workspace, now)) return addItem(cfg.stateDir, it.text, { detail: `[backlog ${it.id}] from ${file}` });
  }
  return undefined;
}

export interface Goal {
  source: "backlog" | "hotspot" | "remeasure";
  /** Each hot spot and re-measure is pulled once (per champion): its key. */
  key: string;
  message: string;
}

/** What the agent is told to end with when its lane has a "Done when" (supervise.doneWhen). */
export const doneHint = (doneWhen?: string) => (doneWhen ? `\nThis lane is done when: ${doneWhen}. If that is met now, end your turn with a line "DONE: <one-line summary>" instead.` : "");

/** A "DONE: summary" line in the agent's last words, when its lane has a "Done when". */
export function doneLine(text: string): string | undefined {
  return /^\s*\**DONE:?\**:?\s*(.+)$/m.exec(text)?.[1]?.trim();
}

/** The next goal for a lane with nothing to do (a, b, c above; undefined: raise idle). `pulled`: keys already pulled. */
export function nextGoal(cfg: LoomConfig, ledger: Ledger, o: { names: string[]; pulled: string[]; now?: Date }): Goal | undefined {
  const np = cfg.supervise.neverPark;
  const hint = doneHint(cfg.supervise.doneWhen);
  if (np.backlog) {
    const it = takeBacklog(cfg, o.names, o.now);
    if (it) return { source: "backlog", key: `backlog:${it.id}`, message: `Nothing was queued, so the harness took the next item of the project backlog (${backlogFile(cfg)}) into your queue: ${it.id} ${it.title}\nCall loom_queue start first. If you need a decision from the user, call loom_ask_user.${hint}` };
  }
  const champion = readState(cfg.stateDir).champion?.label;
  if (np.hotspot && champion) {
    const top = opportunityMap(cfg, ledger).find((x) => x.lever === "kernel" || x.lever === "overhead");
    const key = top && `hotspot:${champion}:${top.target}`;
    if (top && key && !o.pulled.includes(key)) {
      return { source: "hotspot", key, message: `Nothing is queued. The latest profile's top hot spot is ${top.target} (${top.why}; up to +${top.boundPct.toFixed(0)}% ${top.metric}). Work it: profile first if the profile predates ${champion}, check its closed doors in loom_status, then try one change on it. If it is done (at its ceiling, or every lever on it closed), record that with loom_note and end your turn.${hint}` };
    }
  }
  if (np.remeasure && champion && cfg.commands.perf) {
    const key = `remeasure:${champion}`;
    if (!o.pulled.includes(key)) return { source: "remeasure", key, message: `Nothing is queued and no hot spot is open. Re-measure the champion ${champion} on held-out runs: its perf and its held-out guards, fresh, against its stored numbers; record any drift beyond the noise floor with loom_note.${hint}` };
  }
  return undefined;
}
