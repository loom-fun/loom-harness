/**
 * Events: what a watcher (the user's own session, a notifier, the overseer) needs to know, written by the harness
 * from what it observes, so nobody has to read the agent's pane (docs/supervision.md).
 *
 * An append-only JSONL file in the state directory. A reader keeps the index of the next line it has not seen;
 * `waitEvents` sleeps until there is one. Several processes append (the session, the background trial runner), so
 * every event carries its own time and the index is simply the line number.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { commandEnv, shell } from "./platform.ts";

export type EventType =
  | "async-launched"
  | "async-result"
  | "async-cancelled"
  | "promotion-verified"
  | "promotion-demoted"
  | "question" // the agent's run ended asking something, or it called loom_ask_user
  | "idle" // the run ended with nothing queued and nothing in flight
  | "queue-empty"
  | "stalled" // no progress over repeated runs, a trial far past its usual time, a loop, or a block past supervise.blockStaleMin
  | "blocked" // a lane called loom_block (once per block, not per call): informational, the digest flags it once it is old
  | "long-tool" // one tool call running far past the usual
  | "result" // a trial that was not kept (rejected, inconclusive, failed, refused as stale)
  | "kept"
  | "fast-track" // a kept clear win (lib/fasttrack.ts): its dev release starts without waiting for minHours
  | "fix"
  | "baseline"
  | "plateau"
  | "compacted"
  | "reloaded"
  | "policy-review"
  | "high-value-lead"
  | "ranked"
  | "paused"
  | "resumed"
  | "ready-for-release"
  | "released"
  | "promoted-main" // a dev release passed the main checks and was pushed to main (scripts/main-promote.mjs)
  | "promote-main-failed" // a main check failed or could not run (reasons in the text)
  | "scout"
  | "overseer"
  | "inputs" // a guard's or benchmark's inputs are missing (the startup dry run)
  | "champion-failed" // the champion fails the current gate (lib/championcheck.ts)
  | "incident" // something that must not happen happened (an emergency compaction, a compaction summary replaced by another extension)
  | "release-failed" // the autonomous release (lib/autorelease.ts) failed at a step: the reason, retried once if environmental
  | "unpublishable" // a kept champion's package took generator choices from the environment and could not be made clean
  | "infra" // a trial's gate or scenarios crashed on the environment (the champion fails them the same way): unmeasured
  | "decision" // the user recorded a decision for the orchestrator (loom-pi decide)
  | "proposal" // a research round found a strategy-level lever worth a goal (lib/researchround.ts); the orchestrator judges
  | "research" // a research round added, re-rated or closed techniques in KNOWLEDGE.md
  | "stopped";

export interface LoomEvent {
  ts: string;
  type: EventType;
  text: string;
  data?: Record<string, unknown>;
}

const file = (stateDir: string) => path.join(stateDir, "events.jsonl");

export function readEvents(stateDir: string, from = 0): Array<LoomEvent & { index: number }> {
  let raw = "";
  try {
    raw = fs.readFileSync(file(stateDir), "utf-8");
  } catch {
    return [];
  }
  const out: Array<LoomEvent & { index: number }> = [];
  raw.split("\n").forEach((line, index) => {
    if (index < from || !line.trim()) return;
    try {
      out.push({ ...JSON.parse(line), index });
    } catch {
      // a torn line from a concurrent writer is skipped
    }
  });
  return out;
}

/** The index the next event will get: a reader that starts now waits from here. */
export function eventCursor(stateDir: string): number {
  try {
    const raw = fs.readFileSync(file(stateDir), "utf-8");
    return raw.endsWith("\n") || !raw ? raw.split("\n").length - 1 : raw.split("\n").length;
  } catch {
    return 0;
  }
}

/**
 * Record an event. With `supervise.notify` set (a shell template with {type} and {text}), it also runs that command
 * in the background for the types in `supervise.notifyOn`, e.g. notify-send or a chat webhook.
 */
export function emitEvent(cfg: Pick<LoomConfig, "stateDir" | "supervise">, type: EventType, text: string, data?: Record<string, unknown>, now: () => Date = () => new Date()): LoomEvent {
  const ev: LoomEvent = { ts: now().toISOString(), type, text: text.slice(0, 2000), ...(data ? { data } : {}) };
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.appendFileSync(file(cfg.stateDir), JSON.stringify(ev) + "\n");
  const n = cfg.supervise?.notify;
  if (n && cfg.supervise.notifyOn.includes(type)) {
    const quote = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
    const cmd = n.replace(/\{type\}/g, quote(type)).replace(/\{text\}/g, quote(ev.text.slice(0, 300)));
    try {
      const [prog, args] = shell(cmd);
      spawn(prog, args, { detached: true, stdio: "ignore", env: { ...process.env, ...commandEnv() } }).unref();
    } catch {
      // a broken notifier never breaks the harness
    }
  }
  return ev;
}

/** Wait until there are events at or after `from` (of the given types, if any), or the timeout passes. */
export async function waitEvents(stateDir: string, from: number, opts: { types?: string[]; timeoutMs?: number; pollMs?: number } = {}): Promise<Array<LoomEvent & { index: number }>> {
  const deadline = Date.now() + (opts.timeoutMs ?? 3_600_000);
  for (;;) {
    const evs = readEvents(stateDir, from).filter((e) => !opts.types?.length || opts.types.includes(e.type));
    if (evs.length || Date.now() >= deadline) return evs;
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 1000));
  }
}

/** One line per event (newlines in the text become " / "), so a listing can be read and parsed line by line. */
export const formatEvent = (e: LoomEvent & { index?: number }) => `${e.index !== undefined ? `#${e.index} ` : ""}${e.ts.slice(0, 19).replace("T", " ")} ${e.type}: ${e.text.replace(/\s*\n+\s*/g, " / ")}`;
