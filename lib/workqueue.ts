/**
 * The work queue: what the user wants done, in order, with a status per item (docs/supervision.md). It replaces a
 * hand-kept QUEUE.md and a pile of queued chat follow-ups that end up contradicting each other.
 *
 * Only the user adds, moves or drops items (`loom-pi queue`); the agent starts, finishes or stops them (`loom_queue`),
 * one at a time, and parks other ideas. Append-only JSONL, replayed on read.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type ItemStatus = "open" | "active" | "done" | "stopped";

/**
 * A goal, not a recipe (docs/redesign-2026-11-25.md F5): what to reach and what bounds it. The how stays the worker's
 * call; mechanisms and closed doors belong in KNOWLEDGE.md.
 */
export interface Goal {
  goal?: string;
  metric?: string;
  target?: string;
  constraints?: string;
  bound?: string;
}

export interface WorkItem extends Goal {
  id: string;
  title: string;
  detail?: string;
  status: ItemStatus;
  note?: string;
}

type Row =
  | ({ op: "add"; ts: string; id: string; title: string; detail?: string; at?: number } & Goal)
  | { op: "status"; ts: string; id: string; status: ItemStatus; note?: string }
  | { op: "move"; ts: string; id: string; at: number }
  | { op: "drop"; ts: string; id: string };

const file = (stateDir: string) => path.join(stateDir, "queue.jsonl");

function rows(stateDir: string): Row[] {
  try {
    return fs.readFileSync(file(stateDir), "utf-8").split("\n").filter((l) => l.trim()).flatMap((l) => {
      try {
        return [JSON.parse(l) as Row];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

function append(stateDir: string, row: Row): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(file(stateDir), JSON.stringify(row) + "\n");
}

/** Items in order. */
export function items(stateDir: string): WorkItem[] {
  let list: WorkItem[] = [];
  for (const r of rows(stateDir)) {
    const i = list.findIndex((x) => x.id === r.id);
    if (r.op === "add") {
      const it: WorkItem = { id: r.id, title: r.title, detail: r.detail, status: "open", ...goalOf(r) };
      if (r.at !== undefined) list.splice(Math.max(0, Math.min(r.at, list.length)), 0, it);
      else list.push(it);
    } else if (i < 0) continue;
    else if (r.op === "status") list[i] = { ...list[i], status: r.status, note: r.note ?? list[i].note };
    else if (r.op === "move") {
      const [it] = list.splice(i, 1);
      list.splice(Math.max(0, Math.min(r.at, list.length)), 0, it);
    } else if (r.op === "drop") list = list.filter((x) => x.id !== r.id);
  }
  return list;
}

/** The detail of every item ever added, including dropped ones (so a dropped item is not added again). */
export const everAddedDetails = (stateDir: string): string[] => rows(stateDir).flatMap((r) => (r.op === "add" && r.detail ? [r.detail] : []));

/** A change counter: the number of rows, so "did the queue change?" is a comparison of two numbers. */
export const queueVersion = (stateDir: string) => rows(stateDir).length;

const ts = () => new Date().toISOString();

const GOAL_KEYS = ["goal", "metric", "target", "constraints", "bound"] as const;
const goalOf = (o: Goal): Goal => Object.fromEntries(GOAL_KEYS.flatMap((k) => (o[k]?.trim() ? [[k, o[k]!.trim()]] : []))) as Goal;

const IMPERATIVE = /^(?:add|change|replace|set|write|use|move|fuse|split|implement|edit|run|rewrite|unroll|tile|swap|make|create|remove|apply|increase|decrease|reduce|raise|lower|copy|port|build|call|insert|delete|refactor|inline|hoist|merge|switch|convert|load|store|pass|compute)\b/i;

/** Why a detail reads as a step-by-step recipe (three or more numbered steps starting with an imperative), or undefined. */
export function recipeLike(detail: string | undefined): string | undefined {
  const steps = (detail ?? "").split("\n").map((l) => /^\s*(?:\d+[.)]|step\s*\d+[:.)]?)\s+(\S+)/i.exec(l)?.[1]).filter((w): w is string => !!w && IMPERATIVE.test(w));
  return steps.length >= 3 ? `the detail reads as a step-by-step recipe (${steps.length} numbered steps: ${steps.slice(0, 3).join(", ")}, ...): state the goal, metric, target, constraints and bound, and put mechanisms in KNOWLEDGE.md; the how is the worker's call` : undefined;
}

/** The detail and the goal fields, as the worker sees them when it takes the item. */
export function itemText(it: WorkItem): string {
  const g = [it.goal && `goal: ${it.goal}`, it.metric && `metric: ${it.metric}${it.target ? `, target ${it.target}` : ""}`, !it.metric && it.target && `target: ${it.target}`, it.constraints && `constraints: ${it.constraints}`, it.bound && `bound: ${it.bound}`].filter(Boolean).join("; ");
  return [it.detail, g].filter(Boolean).join("\n");
}

export function addItem(stateDir: string, title: string, opts: { detail?: string; at?: number; refuseRecipes?: boolean } & Goal = {}): WorkItem {
  if (!title.trim()) throw new Error("an item needs a title");
  const recipe = opts.refuseRecipes ? recipeLike(opts.detail) : undefined;
  if (recipe) throw new Error(`not added: ${recipe}`);
  const n = rows(stateDir).filter((r) => r.op === "add").length + 1;
  const id = `q${n}`;
  append(stateDir, { op: "add", ts: ts(), id, title: title.trim(), detail: opts.detail?.trim() || undefined, at: opts.at, ...goalOf(opts) });
  return items(stateDir).find((x) => x.id === id)!;
}

function need(stateDir: string, id: string): WorkItem {
  const it = items(stateDir).find((x) => x.id === id);
  if (!it) throw new Error(`no queue item ${id}`);
  return it;
}

export function moveItem(stateDir: string, id: string, at: number): void {
  need(stateDir, id);
  append(stateDir, { op: "move", ts: ts(), id, at });
}

export function dropItem(stateDir: string, id: string): void {
  need(stateDir, id);
  append(stateDir, { op: "drop", ts: ts(), id });
}

/** Reopen a finished or stopped item (the user's decision). */
export function reopenItem(stateDir: string, id: string, note?: string): void {
  need(stateDir, id);
  append(stateDir, { op: "status", ts: ts(), id, status: "open", note });
}

/** The agent's side: one item in progress at a time. Throws a message the agent can act on. */
export function startItem(stateDir: string, id?: string): WorkItem {
  const list = items(stateDir);
  const active = list.find((x) => x.status === "active");
  const it = id ? list.find((x) => x.id === id) : list.find((x) => x.status === "open");
  if (!it) throw new Error(id ? `no queue item ${id}` : "no open item in the queue");
  if (active && active.id !== it.id) throw new Error(`${active.id} (${active.title}) is in progress: finish it (done) or stop it with a reason first`);
  if (it.status === "done" || it.status === "stopped") throw new Error(`${it.id} is already ${it.status}; only the user reopens it`);
  append(stateDir, { op: "status", ts: ts(), id: it.id, status: "active" });
  return { ...it, status: "active" };
}

export function finishItem(stateDir: string, id: string, status: "done" | "stopped", note: string): WorkItem {
  const it = need(stateDir, id);
  if (!note.trim()) throw new Error(status === "done" ? "say in one line what was done (commit, result)" : "a stopped item needs the reason");
  if (it.status === "done" || it.status === "stopped") throw new Error(`${id} is already ${it.status}`);
  // A lever goal (lib/levergoals.ts) closes only with a measured stop reason.
  if (/\[lever-goal /.test(it.detail ?? "") && !/\bt\d+\b/.test(note)) {
    throw new Error("a lever goal closes with a measured stop reason: name the trials that measured it and what they showed (e.g. 't14, t16: acceptance 0.17 -> 0.24, +12% dec_tps; depth 4 adds nothing')");
  }
  append(stateDir, { op: "status", ts: ts(), id, status, note: note.trim() });
  return { ...it, status, note: note.trim() };
}

export const activeItem = (list: WorkItem[]) => list.find((x) => x.status === "active");
export const nextOpen = (list: WorkItem[]) => list.find((x) => x.status === "open");

const MARK: Record<ItemStatus, string> = { open: "[ ]", active: "[>]", done: "[x]", stopped: "[-]" };

export function formatQueue(list: WorkItem[], opts: { detail?: boolean; all?: boolean } = {}): string[] {
  const showAll = opts.all === true;
  const shown = showAll ? list : list.filter((x) => x.status === "open" || x.status === "active");
  const closed = list.length - shown.length;
  const lines = shown.map(
    (x) =>
      `${MARK[x.status]} ${x.id} ${x.title}${x.note ? ` (${x.note.slice(0, 160)})` : ""}${opts.detail && itemText(x) && x.status !== "done" ? `\n      ${itemText(x).slice(0, 800).replace(/\n/g, "\n      ")}` : ""}`,
  );
  if (!showAll && closed > 0) lines.push(`(${closed} closed/stopped item${closed === 1 ? "" : "s"} omitted; pass all: true for history)`);
  return lines;
}

/** When each item was last started and finished (for elapsed times and an estimate of what is left). */
export function itemTimes(stateDir: string): Record<string, { started?: string; finished?: string }> {
  const out: Record<string, { started?: string; finished?: string }> = {};
  for (const r of rows(stateDir)) {
    if (r.op !== "status") continue;
    const t = (out[r.id] ??= {});
    if (r.status === "active") {
      t.started = r.ts;
      delete t.finished;
    } else if (r.status === "done" || r.status === "stopped") t.finished = r.ts;
  }
  return out;
}
