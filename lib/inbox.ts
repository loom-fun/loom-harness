/**
 * The inbox: messages from the user (or the overseer) to the running agent, and standing rules, without typing into
 * its pane (docs/supervision.md).
 *
 * `loom-pi tell` writes one file per message; the session's supervise extension delivers it:
 *   now    at the next turn boundary (pi's steer), never in the middle of a tool call
 *   next   when the current run ends (a follow-up), the default
 *   after  when the current queue item is finished (or at the end of a run with no item in progress)
 *   wake   with the agent's next wake-up for another reason (a trial result, a job's end, another message): while it is
 *          idle waiting on a trial or job the message waits too, instead of re-sending its whole context uncached
 *          for a note that can wait (an idle wake-up cost about $1 at Neon's ~350k context, and one overseer broadcast
 *          woke 15-20 lanes; docs/cost-analysis-2026-12.md). Delivered at once when nothing is in flight to wake it,
 *          and after supervise.wakeMaxHoldMin in any case
 * Delivered messages move to inbox/delivered/, so nothing is delivered twice and the record stays.
 * Standing rules are kept apart (rules.jsonl): they are steered in once and then repeated in every compaction summary.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export type When = "now" | "next" | "after" | "wake";

export interface InboxMessage {
  id: string;
  ts: string;
  text: string;
  when: When;
  from: string;
}

const dir = (stateDir: string) => path.join(stateDir, "inbox");

export function post(stateDir: string, text: string, opts: { when?: When; from?: string } = {}, now: () => Date = () => new Date()): InboxMessage {
  if (!text.trim()) throw new Error("empty message");
  const t = now();
  const msg: InboxMessage = { id: `${t.getTime()}-${Math.random().toString(36).slice(2, 8)}`, ts: t.toISOString(), text: text.trim(), when: opts.when ?? "next", from: opts.from ?? "user" };
  fs.mkdirSync(dir(stateDir), { recursive: true });
  const f = path.join(dir(stateDir), `${msg.id}.json`);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(msg));
  fs.renameSync(`${f}.tmp`, f);
  return msg;
}

export function pending(stateDir: string): InboxMessage[] {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir(stateDir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  return names.flatMap((n) => {
    try {
      return [JSON.parse(fs.readFileSync(path.join(dir(stateDir), n), "utf-8")) as InboxMessage];
    } catch {
      return [];
    }
  });
}

/** Take the pending messages for these delivery moments (and `due`, if given), oldest first, marking them delivered. */
export function take(stateDir: string, when: When[], due: (m: InboxMessage) => boolean = () => true): InboxMessage[] {
  const out: InboxMessage[] = [];
  for (const m of pending(stateDir).filter((x) => when.includes(x.when) && due(x))) {
    const from = path.join(dir(stateDir), `${m.id}.json`);
    const to = path.join(dir(stateDir), "delivered", `${m.id}.json`);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    try {
      fs.renameSync(from, to); // the rename is the claim: two readers cannot both deliver it
      out.push(m);
    } catch {
      // taken by someone else
    }
  }
  return out;
}

/**
 * Whether a "wake" message goes now: the agent is running or about to (its context is warm, or a wake-up is already
 * coming), nothing in flight would wake it, or it has waited maxHoldMin.
 */
export function wakeDue(m: Pick<InboxMessage, "ts">, o: { idle: boolean; waiting: boolean; maxHoldMin: number }, now = Date.now()): boolean {
  return !o.idle || !o.waiting || now - Date.parse(m.ts) >= o.maxHoldMin * 60_000;
}

/** How a message reads to the agent. */
export function formatMessage(m: InboxMessage): string {
  const who = m.from === "user" ? "the user" : m.from;
  return `Message from ${who} (${m.ts.slice(11, 16)} UTC): ${m.text}`;
}

/* ------------------------------------------------------------------------------------------ */
/* standing rules                                                                              */

const rulesFile = (stateDir: string) => path.join(stateDir, "rules.jsonl");

export function addRule(stateDir: string, text: string, now: () => Date = () => new Date()): void {
  if (!text.trim()) throw new Error("empty rule");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(rulesFile(stateDir), JSON.stringify({ ts: now().toISOString(), text: text.trim() }) + "\n");
}

/** The standing rules, oldest first; with `upTo`, only those added by then (the ones folded into the prompt). */
export function standingRules(stateDir: string, upTo?: string): string[] {
  try {
    return fs
      .readFileSync(rulesFile(stateDir), "utf-8")
      .split("\n")
      .filter((l) => l.trim())
      .flatMap((l) => {
        try {
          const r = JSON.parse(l);
          return upTo !== undefined && String(r.ts) > upTo ? [] : [String(r.text)];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}
