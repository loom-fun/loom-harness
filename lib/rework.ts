/**
 * Partial-win / partial-regression "rework" queue with K-Search K=3 rebuild budget (User Addendum, 2026-12-01).
 *
 * A trial that clearly wins one metric (beyond noise) while regressing another is NOT closed as a dead end:
 * it is recorded with status `"rework"` (measured gain + specific regression + routing/gating suggestion),
 * given a K=3 rebuild budget and an explicit `falsifiedIf` predicate before closing, and surfaced by the
 * ranker (`lib/creativity.ts`) by expected value.
 *
 * Credits: K-Search (§2.5, "K-Search: LLM Kernel Generation via Co-Evolving Intrinsic World Model").
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface ReworkAttempt {
  trial: string;
  outcome: "kept" | "still-regresses" | "gain-gone" | "falsified";
  detail: string;
  at: string;
}

export interface ReworkItem {
  id: string;
  trial: string;
  title: string;
  hotspot?: string;
  mechanism?: string;
  gainMetric: string;
  gainPct: number;
  regressedMetric: string;
  /** Positive regression magnitude in % when measured, or null/undefined for a blind guard failure. */
  regressedPct?: number | null;
  suggestion: string;
  falsifiedIf: string;
  maxAttempts: number;
  attempts: ReworkAttempt[];
  status: "rework" | "kept" | "closed";
  closedReason?: string;
  addedAt: string;
}

export interface MetricOutcome {
  verdict?: "better" | "worse" | "inconclusive" | string;
  deltaPct?: number;
}

export interface ReworkClassification {
  isRework: boolean;
  bestWin?: { metric: string; gainPct: number };
  worstRegression?: { metric: string; regressedPct: number | null };
  suggestion?: string;
}

/** Null/NaN-safe formatter for regression percentage ("blind FAIL" when unavailable). */
export function fmtRegressedPct(pct: number | null | undefined): string {
  return typeof pct === "number" && Number.isFinite(pct) ? `-${Math.abs(pct).toFixed(1)}%` : "blind FAIL";
}

/** Null/NaN-safe formatter for positive gain percentage. */
export function fmtGainPct(pct: number | null | undefined): string {
  return typeof pct === "number" && Number.isFinite(pct) ? `+${Math.abs(pct).toFixed(1)}%` : "n/a";
}

/**
 * Detect a split-outcome trial: clearly won >= 1 metric (verdict === "better", |deltaPct| >= minWinPct)
 * while regressing >= 1 other metric (verdict === "worse"). Tolerates blind guard failures where
 * deltaPct is NaN/non-finite (regressedPct = null -> formatted as "blind FAIL").
 */
export function classifyReworkOutcome(
  comparisons: Record<string, MetricOutcome>,
  opts: { minWinPct?: number } = {},
): ReworkClassification {
  const minWin = opts.minWinPct ?? 0.5;
  let bestWin: { metric: string; gainPct: number } | undefined;
  let worstReg: { metric: string; regressedPct: number | null } | undefined;
  for (const [metric, c] of Object.entries(comparisons)) {
    const pct = typeof c?.deltaPct === "number" ? c.deltaPct : Number.NaN;
    if (c?.verdict === "better" && Number.isFinite(pct) && Math.abs(pct) >= minWin) {
      if (!bestWin || Math.abs(pct) > bestWin.gainPct) bestWin = { metric, gainPct: Math.abs(pct) };
    } else if (c?.verdict === "worse") {
      const mag = Number.isFinite(pct) ? Math.abs(pct) : null;
      if (!worstReg || (mag !== null && (worstReg.regressedPct === null || mag > worstReg.regressedPct))) {
        worstReg = { metric, regressedPct: mag };
      }
    }
  }
  if (!bestWin || !worstReg) return { isRework: false };
  return {
    isRework: true,
    bestWin,
    worstRegression: worstReg,
    suggestion: `Gate/route winning regime (${bestWin.metric} ${fmtGainPct(bestWin.gainPct)}) away from regressing regime (${worstReg.metric} ${fmtRegressedPct(worstReg.regressedPct)}): e.g. context/shape threshold, per-preset or per-concurrency routing, or split winning part`,
  };
}

const reworkFile = (stateDir: string) => path.join(stateDir, "rework.jsonl");

export function readReworkItems(stateDir: string): ReworkItem[] {
  const p = reworkFile(stateDir);
  if (!fs.existsSync(p)) return [];
  const byId = new Map<string, ReworkItem>();
  for (const line of fs.readFileSync(p, "utf-8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line) as ReworkItem;
      if (r.id) byId.set(r.id, r);
    } catch {
      // skip malformed line
    }
  }
  return [...byId.values()];
}

export function openReworkItems(stateDir: string): ReworkItem[] {
  return readReworkItems(stateDir).filter((r) => r.status === "rework");
}

function saveRework(stateDir: string, item: ReworkItem): ReworkItem {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.appendFileSync(reworkFile(stateDir), `${JSON.stringify(item)}\n`);
  return item;
}

export function openRework(
  stateDir: string,
  spec: Omit<ReworkItem, "id" | "maxAttempts" | "attempts" | "status" | "addedAt"> & {
    id?: string;
    maxAttempts?: number;
    addedAt?: string;
  },
): ReworkItem {
  const all = readReworkItems(stateDir);
  const item: ReworkItem = {
    ...spec,
    gainPct: typeof spec.gainPct === "number" && Number.isFinite(spec.gainPct) ? Math.abs(spec.gainPct) : 0,
    regressedPct: typeof spec.regressedPct === "number" && Number.isFinite(spec.regressedPct) ? Math.abs(spec.regressedPct) : null,
    id: spec.id ?? `rw${all.length + 1}`,
    maxAttempts: spec.maxAttempts ?? 3,
    attempts: [],
    status: "rework",
    addedAt: spec.addedAt ?? new Date().toISOString(),
  };
  return saveRework(stateDir, item);
}

/**
 * Record a rebuild attempt against a `"rework"` item.
 * Closes to a real closed door ONLY when:
 *   - `outcome === "gain-gone"` or `"falsified"` (the claimed gain itself was not real or `falsifiedIf` hit), OR
 *   - `attempts.length >= item.maxAttempts` (default K=3 rebuild attempts all still regressed).
 */
export function recordReworkAttempt(
  stateDir: string,
  id: string,
  attempt: Omit<ReworkAttempt, "at"> & { at?: string },
): { item: ReworkItem; shouldCloseDoor: boolean } {
  const cur = readReworkItems(stateDir).find((r) => r.id === id);
  if (!cur) throw new Error(`unknown rework item '${id}'`);
  const rec: ReworkAttempt = { ...attempt, at: attempt.at ?? new Date().toISOString() };
  const attempts = [...cur.attempts, rec];
  let status: ReworkItem["status"] = cur.status;
  let closedReason = cur.closedReason;
  if (rec.outcome === "kept") {
    status = "kept";
  } else if (rec.outcome === "gain-gone" || rec.outcome === "falsified") {
    status = "closed";
    closedReason = `${rec.outcome} (${cur.falsifiedIf}): ${rec.detail}`;
  } else if (attempts.length >= cur.maxAttempts) {
    status = "closed";
    closedReason = `all ${attempts.length}/${cur.maxAttempts} rebuild attempts still regressed`;
  }
  const updated: ReworkItem = { ...cur, attempts, status, ...(closedReason ? { closedReason } : {}) };
  saveRework(stateDir, updated);
  return { item: updated, shouldCloseDoor: status === "closed" };
}
