/**
 * Same-failure streaks. Retrying the same kind of change after it has failed the same way several times is the
 * most expensive habit in a long optimization session. After `limit` trials in a row end with the same cause, the
 * result says so; the next trial is refused until the agent has recorded what it learned (loom_note) or asked a
 * companion. A different outcome, or any reflection, resets it.
 */

import type { Ledger, LedgerEntry } from "./ledger.ts";

/** A coarse key for a trial's outcome: the failing stage and the gist of its message, or the verdict. */
export function causeKey(verdict: string | undefined): string | undefined {
  if (!verdict) return undefined;
  const v = verdict.trim();
  if (/^(better|baseline)/.test(v)) return undefined; // a success ends any streak
  const m = /^(?:rejected|failed):\s*([\w-]+):\s*(.*)$/s.exec(v);
  if (m) {
    const gist = m[2]
      .toLowerCase()
      .replace(/[0-9a-f]{7,}|\d+(\.\d+)?/g, "#")
      .replace(/[^a-z# ]+/g, " ")
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 6)
      .join(" ");
    return `${m[1]}: ${gist}`;
  }
  return v.split(/[\s:]/)[0]; // worse, noise, inconclusive
}

export interface Streak {
  count: number;
  key?: string;
  sinceTs?: string;
}

/** The run of identical outcomes at the end of the trial history. */
export function currentStreak(ledger: Ledger): Streak {
  const rows = ledger.query({ kind: "variant" });
  let count = 0;
  let key: string | undefined;
  let sinceTs: string | undefined;
  for (let i = rows.length - 1; i >= 0; i--) {
    // A trial the harness could not measure says nothing about the approach, and a parked exact change is not a
    // failure: neither extends nor ends a streak.
    if (rows[i].verdict?.startsWith("could not measure") || rows[i].verdict?.startsWith("stack:")) continue;
    const k = causeKey(rows[i].verdict);
    if (k === undefined) break;
    if (key === undefined) key = k;
    if (k !== key) break;
    count++;
    sinceTs = rows[i].ts;
  }
  return { count, key, sinceTs };
}

const isReflection = (e: LedgerEntry) => e.kind === "note" || e.kind === "consult" || (e.kind === "lever" && e.source !== "harness");

/** Did the agent record a note, a lever conclusion, or consult a companion after the last trial of the streak? */
export function reflectedSince(ledger: Ledger, afterTs: string): boolean {
  return ledger.read().some((e) => e.ts > afterTs && isReflection(e));
}

/** The note added to a result when a streak reaches the limit. */
export function streakNote(s: Streak, limit: number): string | undefined {
  if (s.count < limit || !s.key) return undefined;
  return `This is the ${ordinal(s.count)} result in a row with the same outcome (${s.key}). More of the same kind of change is unlikely to help. Before the next trial, record what these attempts showed with loom_note (kind lever or finding), then change approach or ask a companion for a different angle.`;
}

/** Refuse the next trial while a streak at the limit has not been reflected on. */
export function streakBlock(ledger: Ledger, limit: number): string | undefined {
  const s = currentStreak(ledger);
  if (s.count < limit || !s.key) return undefined;
  const last = ledger.query({ kind: "variant" }).at(-1)!;
  if (reflectedSince(ledger, last.ts)) return undefined;
  return `Not started: the last ${s.count} trials ended the same way (${s.key}), and nothing has been recorded about why. Record what they showed with loom_note (kind lever or finding) or ask a companion, then change approach and try again.`;
}

const ordinal = (n: number) => `${n}${n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"}`;
