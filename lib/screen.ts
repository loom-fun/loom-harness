/**
 * The perf screen's stop rule (opus P5, neon C4; boxRun.screen, default off). A box-run request may carry a short paired
 * screen (1-2 A/B pairs) that runs first, under the same lock; the full run (gates, guards, confirmation) runs only if
 * the screen passes. The screen only ever rejects: a pass keeps nothing, it lets the full run decide.
 *
 * Rule: per metric, the optimistic bound is the best pair's delta plus slackPct (the noise one pair can hide); the
 * screen rejects when no metric's bound reaches barPct. Why: 60% of rejects were perf regressions (87 by 5% or more)
 * that paid the full gate battery first; correctness gates took 106 of 293 non-kept job-hours (opus §1.4).
 *
 * A screen prints one line per pair: `LOOM_SCREEN METRIC=DELTA_PCT [METRIC=DELTA_PCT ...]`, delta of the candidate
 * against the base in percent, positive is better (the script flips latency-like metrics).
 */

export interface ScreenRule {
  /** The keep bar: a metric must be able to reach this improvement, percent. */
  barPct: number;
  /** Noise allowance on the best pair, percent. */
  slackPct: number;
}

export interface ScreenVerdict {
  verdict: "pass" | "reject";
  /** The best metric's optimistic bound, percent. */
  bestUpperPct: number;
  metric?: string;
  barPct: number;
  pairs: number;
}

/** The LOOM_SCREEN lines of a screen's output: one record of metric deltas per pair. */
export function parseScreen(out: string): Array<Record<string, number>> {
  const pairs: Array<Record<string, number>> = [];
  for (const m of out.matchAll(/^LOOM_SCREEN[ \t]+(.+)$/gm)) {
    const rec: Record<string, number> = {};
    for (const kv of m[1].trim().split(/\s+/)) {
      const [k, v] = kv.split("=");
      const n = Number(v);
      if (k && v !== undefined && Number.isFinite(n)) rec[k] = n;
    }
    if (Object.keys(rec).length) pairs.push(rec);
  }
  return pairs;
}

/** The rule over a screen's pairs; no pairs: pass (nothing to judge by, the full run decides). */
export function screenVerdict(pairs: Array<Record<string, number>>, rule: ScreenRule): ScreenVerdict {
  const best = new Map<string, number>();
  for (const p of pairs) for (const [k, v] of Object.entries(p)) best.set(k, Math.max(best.get(k) ?? -Infinity, v));
  let metric: string | undefined;
  let bestUpper = -Infinity;
  for (const [k, v] of best) if (v + rule.slackPct > bestUpper) [metric, bestUpper] = [k, v + rule.slackPct];
  const r = (x: number) => Math.round(x * 100) / 100;
  if (!best.size) return { verdict: "pass", bestUpperPct: NaN, barPct: rule.barPct, pairs: 0 };
  return { verdict: bestUpper < rule.barPct ? "reject" : "pass", bestUpperPct: r(bestUpper), metric, barPct: rule.barPct, pairs: pairs.length };
}

/** Lower is better for these (latency, time): their delta is flipped so positive is better. */
export const lowerIsBetter = (metric: string) => /(?:_ms|_s|ms|latency|ttft|tpot|time)$/i.test(metric);

/** A ledger round ({c, t} metric values) as screen deltas, percent, positive better. */
export function roundDeltas(round: { c: Record<string, number>; t: Record<string, number> }): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, c] of Object.entries(round.c ?? {})) {
    const t = round.t?.[k];
    if (typeof c !== "number" || typeof t !== "number" || c === 0) continue;
    const d = ((t - c) / Math.abs(c)) * 100;
    out[k] = lowerIsBetter(k) ? -d : d;
  }
  return out;
}

/** How a ledger verdict ended, for the replay: kept (or parked as a positive stack item, or a fix) vs not. */
export const keptVerdict = (v: string) => /^(?:better|fix\b|stack: (?!no )\S+)/i.test(v.trim());

export interface ReplayReport {
  rows: number;
  rejects: number;
  /** Screen rejects of rows that were kept: verdicts the screen would change. */
  changed: Array<{ label?: string; verdict: string; bestUpperPct: number }>;
  /** Rounds the screen would have saved on rows that were not kept anyway. */
  roundsSaved: number;
}

/** The stop rule over existing trial rows (experiments.jsonl kind variant with rounds): its first `pairs` rounds. */
export function replay(rows: Array<{ label?: string; verdict?: string; rounds?: Array<{ c: Record<string, number>; t: Record<string, number> }> }>, rule: ScreenRule, pairs = 2): ReplayReport {
  const rep: ReplayReport = { rows: 0, rejects: 0, changed: [], roundsSaved: 0 };
  for (const r of rows) {
    if (!r.rounds?.length || r.rounds.length < pairs) continue;
    rep.rows++;
    const v = screenVerdict(r.rounds.slice(0, pairs).map(roundDeltas), rule);
    if (v.verdict !== "reject") continue;
    rep.rejects++;
    if (keptVerdict(r.verdict ?? "")) rep.changed.push({ label: r.label, verdict: String(r.verdict).slice(0, 120), bestUpperPct: v.bestUpperPct });
    else rep.roundsSaved += r.rounds.length - pairs;
  }
  return rep;
}
