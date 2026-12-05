/**
 * The winner's-curse audit. Keeping the best of many noisy trials biases each kept gain upward, and the bias adds
 * up. Every few kept changes, the champion is measured directly against the frozen baseline (the first champion),
 * and the measured total is compared with the compounded per-trial claims. A shortfall is reported, never acted on:
 * it tells the agent (and the user) how much of the claimed progress is real.
 */

import type { LoomConfig } from "./config.ts";
import { type MeasureDeps, decide, fmtPct, runRounds } from "./measure.ts";
import { higherIsBetter } from "./stats.ts";
import type { HarnessState } from "./state.ts";

export interface AuditResult {
  ok: boolean;
  text: string;
  /** Per metric: claimed and measured gain in percent (better direction), and the measured interval. */
  metrics: Record<string, { claimedPct: number; measuredPct: number; lowPct: number; highPct: number }>;
}

export async function runAudit(md: MeasureDeps, cfg: LoomConfig, state: HarnessState): Promise<AuditResult> {
  const base = state.baseline;
  const champ = state.champion;
  if (!base?.pkg || !champ?.pkg || base.pkg === champ.pkg) return { ok: false, text: "no audit: the champion is still the baseline", metrics: {} };
  const r = await runRounds(md, base.pkg, champ.pkg, cfg.measure.audit.rounds, 0);
  if (!r.ok) return { ok: false, text: `audit could not measure: ${r.detail}`, metrics: {} };
  const d = decide(r.rounds, cfg);
  const metrics: AuditResult["metrics"] = {};
  const lines: string[] = [];
  for (const [k, c] of Object.entries(d.comparisons)) {
    const claimedFactor = state.claimed?.[k];
    if (claimedFactor === undefined) continue;
    if (cfg.measure.primary.length && !cfg.measure.primary.includes(k)) continue;
    const dir = higherIsBetter(k) ? 1 : -1;
    const claimedPct = (claimedFactor - 1) * 100;
    const measuredPct = dir * c.deltaPct;
    const [lowPct, highPct] = dir > 0 ? [c.ciLowPct, c.ciHighPct] : [-c.ciHighPct, -c.ciLowPct];
    metrics[k] = { claimedPct, measuredPct, lowPct, highPct };
    const holds = claimedPct <= highPct + 0.01; // a hundredth of a point: rounding, not a shortfall
    lines.push(
      `${k}: kept changes claimed ${fmtPct(claimedPct)} in total; measured against baseline ${base.label} now: ${fmtPct(measuredPct)} [${fmtPct(lowPct)}, ${fmtPct(highPct)}]` +
        (holds ? " (claims hold up)" : ` (about ${(claimedPct - measuredPct).toFixed(1)} points of the claimed gain did not hold up: noise kept as wins, or drift)`),
    );
  }
  return { ok: true, text: lines.length ? `audit: ${lines.join("; ")}` : "audit: no claimed metric to check", metrics };
}
