/**
 * Verify-once-per-promotion (Item 1; self-contained, directly importable by both loom-distro and loom-lite).
 *
 * When enabled (`measure.verifyOnPromotion.enabled`):
 *  - Per trial: run only cheap tripwire guards (e.g. heldout, tripwire-greedy) plus perf A/B and exactness checks.
 *    Defer heavy guards (long, c4, undrafted-d0, primary), full gate and scenarios to promotion batches.
 *  - Superseded keeps are never fully gated; they only re-measure perf on the new champion.
 *  - A passing speed trial becomes a *provisional* champion; subsequent trials measure against it.
 *  - After `batchKeeps` provisional keeps (default 3), `maxHours` (default 2 h), or before any release, the full
 *    verification suite runs ONCE on the batch tip. If it fails, `bisectProvisionalBatch` binary-searches the
 *    provisional keeps (`O(log2 N)`), demotes the first failing culprit (recorded as a closed door), and promotes
 *    the last passing keep (or restores the prior confirmed champion).
 *  - Releases (`lib/release.ts`) refuse to publish while any provisional keeps remain unverified.
 */

import type { GuardRegime, LoomConfig } from "./config.ts";
import type { Champion, HarnessState } from "./state.ts";

export interface VerifyOnPromotionConfig {
  enabled: boolean;
  /** Trigger promotion verification after this many provisional keeps (default 3). */
  batchKeeps: number;
  /** Trigger promotion verification after this many hours since the oldest provisional keep (default 2). */
  maxHours: number;
  /** Guard names kept per trial as cheap tripwires (default ["heldout", "tripwire-greedy", "tripwire"]). */
  tripwireGuards: string[];
}

export interface ProvisionalKeep {
  trial: string;
  commit: string;
  pkg?: string;
  pkgHash?: string;
  lever: string;
  keptAt: string;
  env?: Record<string, string>;
  envDiff?: { vs: string; set: Record<string, string>; removed: string[] };
  metrics?: Record<string, number>;
}

export interface PromotionState {
  /** Last champion that passed the full verification suite. */
  confirmed?: Champion;
  /** Unverified provisional keeps stacked since `confirmed`, oldest first. */
  provisional: ProvisionalKeep[];
  lastVerifiedAt?: string;
}

export const DEFAULT_VERIFY_ON_PROMOTION: VerifyOnPromotionConfig = {
  enabled: false,
  batchKeeps: 3,
  maxHours: 2,
  tripwireGuards: ["heldout", "tripwire-greedy", "tripwire"],
};

/** Filter guard regimes for a single trial: all guards when off or in fix mode, tripwires only when on. */
export function selectTrialGuards(
  cfg: LoomConfig,
  allGuards: GuardRegime[],
  input: { fix?: boolean },
): { run: GuardRegime[]; deferred: GuardRegime[] } {
  const vp = cfg.measure.verifyOnPromotion;
  if (!vp?.enabled || input.fix) return { run: allGuards, deferred: [] };
  const allow = new Set((vp.tripwireGuards ?? DEFAULT_VERIFY_ON_PROMOTION.tripwireGuards).map((s) => s.toLowerCase()));
  const run: GuardRegime[] = [];
  const deferred: GuardRegime[] = [];
  for (const g of allGuards) {
    if (allow.has(g.name.toLowerCase()) || g.when === "acceptance") run.push(g);
    else deferred.push(g);
  }
  return { run, deferred };
}

/** Whether per-trial full gate & serving scenarios are deferred to the promotion batch. */
export function shouldDeferGate(cfg: LoomConfig, input: { fix?: boolean }, hasChampion: boolean): boolean {
  return !!cfg.measure.verifyOnPromotion?.enabled && hasChampion && !input.fix;
}

/** Whether the current provisional batch is due for full promotion verification. */
export function promotionBatchDue(
  cfg: LoomConfig,
  promo: PromotionState | undefined,
  now = Date.now(),
): { due: boolean; reason?: string } {
  const vp = cfg.measure.verifyOnPromotion;
  if (!vp?.enabled || !promo?.provisional?.length) return { due: false };
  const n = promo.provisional.length;
  const maxKeeps = Math.max(1, vp.batchKeeps ?? 3);
  if (n >= maxKeeps) return { due: true, reason: `${n} provisional keep(s) reached batch limit (${maxKeeps})` };
  const oldestMs = Date.parse(promo.provisional[0].keptAt);
  const ageH = Number.isFinite(oldestMs) ? (now - oldestMs) / 3_600_000 : 0;
  const maxH = vp.maxHours ?? 2;
  if (maxH > 0 && ageH >= maxH) return { due: true, reason: `oldest provisional keep ${promo.provisional[0].trial} is ${ageH.toFixed(1)}h old (>= ${maxH}h)` };
  return { due: false };
}

export interface BisectOutcome {
  ok: boolean;
  /** Champion promoted to confirmed (tip on PASS; last passing provisional keep or prior confirmed on FAIL). */
  promoted?: ProvisionalKeep | Champion;
  /** First provisional keep that failed verification (undefined on PASS). */
  culprit?: { keep: ProvisionalKeep; detail?: string };
  /** Later provisional keeps rolled back because they sat on top of `culprit`. */
  rolledBack: ProvisionalKeep[];
  /** Number of full-suite verification calls executed. */
  checks: number;
}

/**
 * Verify a promotion batch of provisional keeps (`[0..n-1]`, oldest first).
 *  - Verifies the tip `n-1` first (1 check in the common PASS case).
 *  - On failure, binary-searches for the first failing index `bad` in `O(log2 n)` checks:
 *    indices `< bad` passed (so `bad - 1`, or `confirmed`, is the new confirmed champion);
 *    index `bad` is the culprit to demote and record as a closed door;
 *    indices `> bad` are rolled back.
 */
export async function bisectProvisionalBatch(
  confirmed: Champion | undefined,
  provisional: ProvisionalKeep[],
  verify: (keep: ProvisionalKeep) => Promise<{ ok: boolean; detail?: string }>,
): Promise<BisectOutcome> {
  if (!provisional.length) return { ok: true, promoted: confirmed, rolledBack: [], checks: 0 };
  let checks = 0;
  const tipIdx = provisional.length - 1;
  checks++;
  const tipRes = await verify(provisional[tipIdx]);
  if (tipRes.ok) {
    return { ok: true, promoted: provisional[tipIdx], rolledBack: [], checks };
  }
  let lo = 0;
  let hi = tipIdx;
  let badDetail = tipRes.detail;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    checks++;
    const r = await verify(provisional[mid]);
    if (r.ok) {
      lo = mid + 1;
    } else {
      hi = mid;
      badDetail = r.detail;
    }
  }
  const culprit = provisional[lo];
  const promoted = lo > 0 ? provisional[lo - 1] : confirmed;
  const rolledBack = provisional.slice(lo + 1);
  return {
    ok: false,
    promoted,
    culprit: { keep: culprit, detail: badDetail },
    rolledBack,
    checks,
  };
}

/** Refusal message for lib/release.ts: never release a provisional (unverified) champion. */
export function releaseGateError(cfg: LoomConfig, state: HarnessState): string | undefined {
  if (!cfg.measure.verifyOnPromotion?.enabled) return undefined;
  const pending = state.promotion?.provisional ?? [];
  if (!pending.length) return undefined;
  return `champion ${state.champion?.label ?? "?"} is provisional (${pending.length} unverified keep(s): ${pending.map((p) => p.trial).join(", ")}); run promotion verification before releasing`;
}
