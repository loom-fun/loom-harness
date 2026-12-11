/**
 * loom_submit's verdict over a recipe's pairs (docs/submit.md "Verdict"), pure: lib/submitrun.ts judges each look with
 * it, and lib/shadow.ts replays it over a lane's past A/B results.
 */

import type { LoomConfig } from "./config.ts";
import { type Decided, type Round, decide, fmtPct } from "./measure.ts";
import type { Recipe } from "./recipe.ts";

/**
 * Is a metric better higher, for this recipe: yes unless bench.lowerIsBetter names it. Never guessed from the name (the
 * trial runner's suffix rule would read tok_s as seconds): a recipe's metrics are the project's own words.
 */
export const upFor = (r: Recipe) => (k: string) => !r.bench.lowerIsBetter.includes(k);

/** The configuration decide() judges a recipe's pairs under: its primary metrics and noise floor, nothing else. */
export function benchCfg(cfg: LoomConfig, r: Recipe, primaryOnly: boolean): LoomConfig {
  return {
    ...cfg,
    noiseFloorPct: r.keep.noiseFloorPct,
    measure: { ...cfg.measure, looks: r.bench.looks, primary: primaryOnly ? r.bench.primary : [], ignore: [], tradeoff: undefined, approvedTrade: undefined, anyPrimaryWins: false },
  } as LoomConfig;
}

const onlyMetrics = (rounds: Round[], keep: string[]) => (keep.length ? rounds.map((r) => ({ ...r, champ: pick(r.champ, keep), trial: pick(r.trial, keep) })) : rounds);
const pick = (m: Record<string, number>, keys: string[]) => Object.fromEntries(Object.entries(m).filter(([k]) => keys.includes(k)));

export interface LookJudgment {
  state: "keep" | "worse" | "regress" | "noise" | "continue" | "inconclusive";
  /** Every metric's comparison (for the report and the regression check). */
  decided: Decided;
  why: string;
}

/**
 * What the pairs so far say (pure). Keep needs every primary metric better (its interval above the floor); a primary
 * worse, or any metric confidently down more than maxRegressPct, rejects; every primary resolved but
 * not all better rejects as noise, unless the machine cannot resolve a gain worth keeping (its calibrated floor is above
 * keep.noiseFloorPct and the estimate is up); anything open continues to the next look, and is inconclusive after the last.
 * maxRegressPct vetoes only a confident regression (the interval's best end below -maxRegressPct), never one noisy row.
 */
export function judgeLook(rounds: Round[], cfg: LoomConfig, r: Recipe, floors: Record<string, number>, last: boolean): LookJudgment {
  const up = upFor(r);
  const conf = last ? 0.95 : 0.99;
  const all = decide(rounds, benchCfg(cfg, r, false), conf, floors, up);
  const primary = r.bench.primary.length ? r.bench.primary : Object.keys(all.comparisons);
  const p = decide(onlyMetrics(rounds, primary), benchCfg(cfg, r, true), conf, floors, up);
  const pc = primary.map((k) => [k, all.comparisons[k]] as const).filter(([, c]) => !!c);
  const oriented = (k: string, x: number) => (up(k) ? x : -x);
  if (!pc.length) return { state: last ? "inconclusive" : "continue", decided: all, why: `none of the primary metrics (${primary.join(", ")}) was in the bench's pairs` };
  const worse = pc.find(([, c]) => c.verdict === "worse");
  if (worse) return { state: "worse", decided: all, why: `worse: ${worse[0]} ${fmtPct(worse[1].deltaPct)} [${fmtPct(worse[1].ciLowPct)}, ${fmtPct(worse[1].ciHighPct)}]` };
  // A confident regression only: even the interval's best end is down more than maxRegressPct (one noisy row is not).
  const regress = Object.entries(all.comparisons).find(([k, c]) => Number.isFinite(c.ciHighPct) && oriented(k, up(k) ? c.ciHighPct : c.ciLowPct) < -r.keep.maxRegressPct);
  if (regress) return { state: "regress", decided: all, why: `${regress[0]} down ${fmtPct(regress[1].deltaPct)} [${fmtPct(regress[1].ciLowPct)}, ${fmtPct(regress[1].ciHighPct)}], confidently more than keep.maxRegressPct ${r.keep.maxRegressPct}%` };
  if (rounds.length < 3) return { state: last ? "inconclusive" : "continue", decided: all, why: `only ${rounds.length} pair(s)` };
  if (pc.every(([, c]) => c.verdict === "better")) return { state: "keep", decided: all, why: pc.map(([k, c]) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]`).join(", ") };
  const open = pc.find(([, c]) => c.verdict === "inconclusive");
  if (open) return { state: last ? "inconclusive" : "continue", decided: all, why: p.reason };
  // A flat primary whose floor is the machine's resolution (calibrated above keep.noiseFloorPct), with the estimate up and
  // a worthwhile gain still inside its interval, is not resolved: more pairs, else the agent judges from the numbers.
  // (The pilot's first verdict rejected +2.1% [-1.5, +5.7] on a 4.5% calibrated floor as "no gain".)
  const best = (k: string, c: Decided["comparisons"][string]) => oriented(k, up(k) ? c.ciHighPct : c.ciLowPct);
  const unresolved = pc.filter(([k, c]) => c.verdict === "noise" && (floors[k] ?? 0) > r.keep.noiseFloorPct && oriented(k, c.deltaPct) > 0 && best(k, c) > r.keep.noiseFloorPct);
  if (unresolved.length) return { state: last ? "inconclusive" : "continue", decided: all, why: `not resolvable on this machine: ${unresolved.map(([k, c]) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}] inside its ${floors[k]}% floor`).join(", ")}` };
  const flat = pc.filter(([, c]) => c.verdict === "noise").map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`);
  const won = pc.filter(([, c]) => c.verdict === "better").map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`);
  return { state: "noise", decided: all, why: won.length ? `not every primary metric gained: ${flat.join(", ")} (${won.join(", ")} did)` : `no gain beyond the floor on ${flat.join(", ")}` };
}

