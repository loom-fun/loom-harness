// Fast-track (harness_tasks/fast_track_20261125.md): a clear win is a (focus) primary resolved better whose CI lower
// bound clears max(fastTrack.minLowerPct, fastTrack.floorMult x the box's floor), with no resolved loss (decide()
// returns "worse" first). It only speeds things up: perf stops at an interim look, the dev release skips minHours,
// the finish takes the GPU at "release" priority and devtest sees FAST-TRACK. Every quality step still runs.
import type { LoomConfig } from "./config.ts";
import type { Decided } from "./measure.ts";
import { higherIsBetter } from "./stats.ts";

export interface FastTrack {
  metric: string;
  lowPct: number;
  thresholdPct: number;
  pairs: number;
}

/** Confidence of the clear-win test at an interim look: 99% at 3 pairs or fewer, 95% from 6 (supervisor 2026-11-25). */
export const lookConfidence = (pairs: number): number => (pairs <= 3 ? 0.99 : 0.95);

export function clearWin(d: Decided | undefined, cfg: LoomConfig, floors: Record<string, number>): FastTrack | undefined {
  const ft = cfg.fastTrack;
  // A trade (a win bought with a resolved loss) is never a clear win: it takes the normal path.
  if (!ft?.enabled || !d || d.verdict !== "better" || d.trade) return undefined;
  const primary = cfg.measure.primary.length ? cfg.measure.primary : Object.keys(d.comparisons);
  let best: FastTrack | undefined;
  for (const k of primary) {
    const c = d.comparisons[k];
    if (!c || c.verdict !== "better") continue;
    const low = higherIsBetter(k) ? c.ciLowPct : -c.ciHighPct;
    const thresholdPct = Math.max(ft.minLowerPct, ft.floorMult * (floors[k] ?? cfg.noiseFloorPct));
    if (low >= thresholdPct && (!best || low - thresholdPct > best.lowPct - best.thresholdPct)) best = { metric: k, lowPct: low, thresholdPct, pairs: d.pairs };
  }
  return best;
}
