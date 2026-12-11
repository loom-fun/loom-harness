/**
 * The fleet watchdog (scripts/watchdog.mjs, `loom-pi watchdog`): a check from outside herdr, meant for a systemd --user
 * timer (templates/systemd/), of what no agent inside herdr can notice: herdr's server gone, a registered agent gone,
 * a lane whose pi exited and left its pane at a shell prompt.
 *
 * On 2026-12-08 systemd-oomd killed the terminal scope that held `herdr server`, and every agent of three projects
 * went with it; nobody noticed until the user came back. The registry (~/.cache/loom-harness/agents.json, written by
 * `loom-pi pane new`) says which agents should exist; herdr's agent.list and pane.list say which do.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface RegisteredAgent {
  name: string;
  /** "loom-pi" (a lane) or "claude" (an overseer). */
  kind: string;
  /** The project: herdr workspace label, mail project, and `<project>-overseer` for alerts. */
  project: string;
  dir: string;
  /** The arguments it was started with (pi's for a lane). */
  args: string[];
}

/** The registry's agents; nothing when it is missing or unreadable (the watchdog then only checks herdr). */
export function readRegistry(file: string): RegisteredAgent[] {
  let raw: any;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return [];
  }
  const list: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.agents) ? raw.agents : raw && typeof raw === "object" ? Object.entries(raw).map(([name, v]: [string, any]) => ({ name, ...v })) : [];
  return list
    .filter((a) => a && typeof a.name === "string" && typeof a.dir === "string")
    .map((a) => ({ name: a.name, kind: String(a.kind ?? "loom-pi"), project: String(a.project ?? a.label ?? path.basename(path.dirname(a.dir))), dir: a.dir, args: Array.isArray(a.args) ? a.args.map(String) : [] }));
}

/** What herdr shows: its detected agents and its panes (agent field only where an agent runs). */
export interface HerdrView {
  agents: Array<{ name?: string; agent?: string; pane_id: string; cwd?: string; agent_status?: string }>;
  panes: Array<{ pane_id: string; agent?: string; cwd?: string; foreground_cwd?: string }>;
}

export type Problem =
  | { kind: "herdr-down"; key: string; text: string }
  | { kind: "agent-exited"; key: string; text: string; agent: RegisteredAgent; pane: string }
  | { kind: "agent-gone"; key: string; text: string; agent: RegisteredAgent };

/** The problems in one look: `view` is herdr's state, or the error reaching it. */
export function checkFleet(registry: RegisteredAgent[], view: HerdrView | Error): Problem[] {
  if (view instanceof Error) return [{ kind: "herdr-down", key: "herdr-down", text: `herdr's server does not answer (${view.message}): every agent in it is gone` }];
  const live = new Set(view.agents.map((a) => a.name).filter(Boolean));
  const out: Problem[] = [];
  for (const a of registry) {
    if (live.has(a.name)) continue;
    // pi exited and left its shell in the pane: a pane in the agent's directory with no agent in it.
    const pane = view.panes.find((p) => !p.agent && path.resolve(p.cwd ?? p.foreground_cwd ?? "/nonexistent") === path.resolve(a.dir));
    if (pane) out.push({ kind: "agent-exited", key: `exited:${a.name}`, text: `${a.kind} agent ${a.name} (${a.project}) exited; its pane ${pane.pane_id} is still open in ${a.dir}`, agent: a, pane: pane.pane_id });
    else out.push({ kind: "agent-gone", key: `gone:${a.name}`, text: `${a.kind} agent ${a.name} (${a.project}) is not in herdr (no agent, no pane in ${a.dir})`, agent: a });
  }
  return out;
}

/** What the watchdog remembers between looks: problems already reported, and restarts per agent. */
export interface WatchMemo {
  reported: Record<string, string>;
  restarts: Record<string, string[]>;
}

export function readMemo(file: string): WatchMemo {
  try {
    const m = JSON.parse(fs.readFileSync(file, "utf-8"));
    return { reported: m.reported ?? {}, restarts: m.restarts ?? {} };
  } catch {
    return { reported: {}, restarts: {} };
  }
}

/**
 * The problems not reported yet (an alert once per problem, not every 2 minutes), and the memo with the resolved ones
 * forgotten, so a problem that comes back is reported again.
 */
export function newProblems(problems: Problem[], memo: WatchMemo, now: Date): { fresh: Problem[]; memo: WatchMemo } {
  const reported: Record<string, string> = {};
  const fresh: Problem[] = [];
  for (const p of problems) {
    reported[p.key] = memo.reported[p.key] ?? now.toISOString();
    if (!memo.reported[p.key]) fresh.push(p);
  }
  return { fresh, memo: { ...memo, reported } };
}

/** Whether `name` may be restarted now: at most `max` restarts in the last hour (a lane that dies at once is not looped). */
export function mayRestart(memo: WatchMemo, name: string, now: Date, max = 3): boolean {
  return (memo.restarts[name] ?? []).filter((t) => now.getTime() - Date.parse(t) < 3_600_000).length < max;
}

export function recordRestart(memo: WatchMemo, name: string, now: Date): WatchMemo {
  const recent = (memo.restarts[name] ?? []).filter((t) => now.getTime() - Date.parse(t) < 3_600_000);
  return { ...memo, restarts: { ...memo.restarts, [name]: [...recent, now.toISOString()] } };
}

/** A lane's pi arguments for a restart: what it was started with, continuing its last session. */
export function restartArgs(a: RegisteredAgent): string[] {
  return [...a.args.filter((x) => x !== "--continue" && x !== "-c"), "--continue"];
}
