/**
 * The stuck detector (after OpenHands' stuck_detector.py): loops a lane can sit in for hours while every turn looks
 * busy. From the session's recent tool calls, deterministic:
 *   - the same call failing with the same error `errorRepeats` (3) times in a row;
 *   - the same look (a read, a status, a log tail) `lookRepeats` (4) times in a row, nothing else done;
 *   - `blockCycles` (3) loom_block calls within `blockWindowMin` (10) minutes with nothing done in between (woken,
 *     re-blocked; qwen38dual's system lane re-blocked 529 times in 89 h).
 * The supervisor steers the agent once, naming the loop; if the loop goes on, it raises stalled (extensions/supervise.ts).
 */

import { isPollingCall } from "./polling.ts";

export interface StuckCall {
  tool: string;
  /** The call's arguments, normalized: two calls with the same key are the same call. */
  key: string;
  /** The error's gist when the call failed. */
  error?: string;
  /** Only looked at something. */
  look: boolean;
  /** Changed something (an edit, a trial, a note). */
  progress: boolean;
  ts: number;
  /** A short description for the message. */
  what: string;
}

export interface Loop {
  kind: "error" | "look" | "block";
  key: string;
  /** How many calls make the loop now: a loop that grows after the steer goes on. */
  count: number;
  /** The message to the agent. */
  text: string;
}

export interface StuckOpts {
  errorRepeats: number;
  lookRepeats: number;
  blockCycles: number;
  blockWindowMin: number;
}

/** Waits by design are not looks: job_status and loom_trial wait for their job; loom_block has its own rule. */
const WAITS = new Set(["job_status", "loom_trial", "loom_block"]);
const READS = new Set(["read", "ls", "grep", "find"]);

/** One finished tool call as the detector sees it. */
export function stuckCall(tool: string, args: unknown, o: { isError?: boolean; result?: any; progress: boolean; ts: number; wrappers?: string[] }): StuckCall {
  const a = (args ?? {}) as Record<string, unknown>;
  const key = JSON.stringify(Object.keys(a).sort().map((k) => [k, a[k]])).slice(0, 600);
  const arg = a.command ?? a.path ?? a.pattern ?? a.name ?? a.on ?? "";
  const what = `${tool}${arg ? ` ${String(arg).split("\n")[0].slice(0, 100)}` : ""}`;
  return { tool, key, ...(o.isError ? { error: errorGist(o.result) } : {}), look: !WAITS.has(tool) && (READS.has(tool) || isPollingCall(tool, args, o.wrappers)), progress: o.progress, ts: o.ts, what };
}

/** The error's last line with numbers masked (times, pids, line numbers differ from one try to the next). */
export function errorGist(result: any): string {
  const text = Array.isArray(result?.content) ? result.content.filter((c: any) => c?.type === "text").map((c: any) => c.text).join("\n") : String(result ?? "");
  const last = text.split("\n").map((l: string) => l.trim()).filter(Boolean).at(-1) ?? "";
  return last.replace(/\d+/g, "#").slice(0, 160);
}

/** How many of the newest calls are the same as the newest one, by `same`. */
function run(h: StuckCall[], same: (a: StuckCall, b: StuckCall) => boolean): number {
  const last = h.at(-1)!;
  let n = 0;
  for (let i = h.length - 1; i >= 0 && same(h[i], last); i--) n++;
  return n;
}

/** The loop the newest calls are in, if any. */
export function detectLoop(h: StuckCall[], now: number, o: StuckOpts): Loop | undefined {
  const last = h.at(-1);
  if (!last) return undefined;
  if (last.error !== undefined && o.errorRepeats > 0) {
    const n = run(h, (a, b) => a.tool === b.tool && a.key === b.key && a.error === b.error);
    if (n >= o.errorRepeats) {
      return { kind: "error", key: `error:${last.tool}:${last.key}:${last.error}`, count: n, text: `Loop: ${last.what} failed ${n} times in a row with the same error ("${last.error}"). Running it again will not change that. Change approach: find the error's cause, or use a different command or tool; if you need something you cannot get, call loom_block or loom_ask_user.` };
    }
  }
  if (last.look && o.lookRepeats > 0) {
    const n = run(h, (a, b) => a.look && a.tool === b.tool && a.key === b.key);
    if (n >= o.lookRepeats) {
      return { kind: "look", key: `look:${last.tool}:${last.key}`, count: n, text: `Loop: the same look (${last.what}) ${n} times in a row with nothing else done; it shows the same thing. Act on what it shows, do other work, or end your turn: a job's or trial's end wakes you.` };
    }
  }
  if (last.tool === "loom_block" && o.blockCycles > 0) {
    // Blocks in the window, back to the newest call that changed something.
    let n = 0;
    for (let i = h.length - 1; i >= 0 && !h[i].progress && now - h[i].ts <= o.blockWindowMin * 60_000; i--) if (h[i].tool === "loom_block") n++;
    if (n >= o.blockCycles) {
      return { kind: "block", key: "block", count: n, text: `Loop: ${n} loom_block calls in ${o.blockWindowMin} min with nothing done in between: being woken and blocking again moves nothing. Do independent work (the queue, the backlog, a profile of the hot spot), or end your turn and stay blocked; you are woken when what you wait for arrives.` };
    }
  }
  return undefined;
}
