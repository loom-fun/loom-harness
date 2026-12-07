/**
 * Exploit, then diversify, then escalate. A run of trials with no keep says the current line of attack is spent, whatever
 * the individual causes were (the streak rule only catches the same cause repeated). After `rules.diversify` trials in a
 * row without a keep, the result asks for a materially different mechanism or hot spot; after `rules.escalate`, for a
 * companion from another model family before the next trial. A note on the result, never a refusal.
 *
 * Borrowed from KernelForge's search policy (AMD-AGI/Hyperloom, MIT): one round without a new best switches the
 * implementer to "diversify", two hand the search to another agent profile or a supervisor.
 */

import { inferFamilies } from "./closeddoors.ts";
import type { LoomConfig } from "./config.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";

export interface NoKeepRun {
  count: number;
  rows: LedgerEntry[];
}

// Verdicts that say nothing about the approach: neither extend nor end a run.
const NEUTRAL = /^(could not measure|stack:|awaiting|superseded)/;

/** The concluded trials since the last keep (or the baseline), oldest first. */
export function noKeepRun(ledger: Ledger): NoKeepRun {
  const rows = ledger.query({ kind: "variant" });
  const run: LedgerEntry[] = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    const v = rows[i].verdict ?? "";
    if (/^(better|baseline)/.test(v)) break;
    if (!v || NEUTRAL.test(v)) continue;
    run.unshift(rows[i]);
  }
  return { count: run.length, rows: run };
}

function tally(xs: string[]): Array<[string, number]> {
  const m = new Map<string, number>();
  for (const x of xs) m.set(x, (m.get(x) ?? 0) + 1);
  return [...m].sort((a, b) => b[1] - a[1]);
}

/** The note for a trial result, at every `rules.diversify` trials without a keep; undefined otherwise or when off. */
export function diversifyNote(cfg: Pick<LoomConfig, "workspace" | "profile" | "rules">, ledger: Ledger): string | undefined {
  const every = cfg.rules.diversify ?? 0;
  if (every <= 0) return undefined;
  const run = noKeepRun(ledger);
  if (run.count < every || run.count % every !== 0) return undefined;
  const families = tally(run.rows.flatMap((r) => inferFamilies(cfg, r.kernels ?? [], `${r.hypothesis ?? ""} ${r.mechanism ?? ""}`)));
  const principles = [...new Set(run.rows.map((r) => r.principle).filter((p): p is string => !!p))];
  const where = families.length ? ` (${families[0][1]} of them on ${families[0][0]})` : "";
  const tried = principles.length ? `; principles tried: ${principles.join(", ")}` : "";
  const escalate = cfg.rules.escalate ?? 0;
  if (escalate > 0 && run.count >= escalate) {
    return `No keep in the last ${run.count} trials${where}${tried}. Escalate: before the next trial, ask a companion from a different model family for structurally different options (not a tweak of these), and record its answer with loom_note.`;
  }
  return `No keep in the last ${run.count} trials${where}${tried}. Diversify: make the next trial a materially different mechanism (a principle not tried in this run) or move to another hot spot, picked from the largest remaining gap in the profile.`;
}
