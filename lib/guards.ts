/**
 * Guard regimes: non-inferiority checks on the regimes a change was not aimed at.
 *
 * A trial is decided on its primary metrics (short-context decode, say). A change that wins there can lose
 * elsewhere: long-context decode, long prefill, concurrent throughput. Before a win is kept, each guard regime is
 * measured champion-vs-candidate, interleaved, and the change is kept only if every guard metric's interval shows it
 * is not worse by more than the margin. "No detectable regression" is not enough: with few pairs nothing is
 * detectable, so the burden is on the candidate to show it is not worse.
 */

import type { GuardRegime, LoomConfig } from "./config.ts";
import { type MeasureDeps, type Round, fmtPct, outlierRounds, runRounds, usableRounds } from "./measure.ts";
import { comparePaired, higherIsBetter } from "./stats.ts";
import { type WarmPair, warmEnabledForGuard } from "./warm.ts";

export type GuardVerdict = "ok" | "regressed" | "uncertain";

export interface GuardMetricResult {
  metric: string;
  /** Change in the better direction, percent, and its interval (positive is better). */
  gainPct: number;
  lowPct: number;
  highPct: number;
  verdict: GuardVerdict;
}

export interface GuardResult {
  name: string;
  /** Wall time of this guard (its runs and re-runs), for ordering guards cheapest first next time. */
  seconds?: number;
  verdict: GuardVerdict | "error";
  pairs: number;
  metrics: GuardMetricResult[];
  detail: string;
  /** For an error: the arm whose run failed (the champion's: the guard itself is broken). */
  failedArm?: "champ" | "trial";
}

/** Pure: judge rounds for one guard. */
export function judgeGuard(g: GuardRegime, rounds: Round[], cfg: LoomConfig): Omit<GuardResult, "name" | "detail"> & { detail: string } {
  const { used } = usableRounds(rounds, cfg.measure.armDiffC);
  const keys = new Set<string>();
  for (const r of used) for (const k of Object.keys(r.trial)) if (k in r.champ && typeof r.trial[k] === "number") keys.add(k);
  const wanted = g.metrics?.length ? g.metrics.filter((k) => keys.has(k)) : [...keys].filter((k) => !/^(ready_s|prompt_tokens)$/.test(k));
  const metrics: GuardMetricResult[] = [];
  for (const k of wanted) {
    const c = comparePaired(
      used.map((r) => r.champ[k]),
      used.map((r) => r.trial[k]),
      { floorPct: 0, higherIsBetter: higherIsBetter(k), confidence: 0.95, minPairs: 2 },
    );
    const dir = higherIsBetter(k) ? 1 : -1;
    const [lowPct, highPct] = dir > 0 ? [c.ciLowPct, c.ciHighPct] : [-c.ciHighPct, -c.ciLowPct];
    const gainPct = dir * c.deltaPct;
    // A user-approved trade's loss metric (measure.approvedTrade) is held to the larger of the margin and its bound.
    const margin = Math.max(g.marginPct, cfg.measure.approvedTrade?.losses[k] ?? 0);
    const verdict: GuardVerdict = !Number.isFinite(lowPct) ? "uncertain" : lowPct > -margin ? "ok" : highPct < -margin ? "regressed" : "uncertain";
    metrics.push({ metric: k, gainPct, lowPct, highPct, verdict });
  }
  const verdict: GuardVerdict = metrics.some((m) => m.verdict === "regressed") ? "regressed" : metrics.some((m) => m.verdict === "uncertain") || !metrics.length ? "uncertain" : "ok";
  const detail = metrics.map((m) => `${m.metric} ${fmtPct(m.gainPct)} [${fmtPct(m.lowPct)}, ${fmtPct(m.highPct)}] ${m.verdict}`).join("; ") || "no guard metrics measured";
  return { verdict, pairs: used.length, metrics, detail };
}

/**
 * Pairs a guard needs to resolve its margin, from this machine's calibrated floors (the half-width at `calPairs`
 * pairs): the half-width shrinks with the square root of the pairs. g.pairs when no guard metric is calibrated.
 */
export function guardPairs(g: GuardRegime, floors: Record<string, number>, calPairs: number, maxPairs: number): number {
  const need = (g.metrics ?? Object.keys(floors)).filter((k) => floors[k] !== undefined).map((k) => Math.ceil(calPairs * (floors[k] / g.marginPct) ** 2));
  return Math.min(maxPairs, Math.max(g.pairs, ...need));
}

/**
 * Still uncertain at the most pairs a guard gets (measure.guardMaxPairs): it passes when every uncertain metric's point
 * estimate is within the guard's margin (its interval is only wide), and is settled as regressed (the trial is
 * rejected) when one is worse than the margin. More pairs rarely settle it: t63 spent 47 min on guards to end
 * "uncertain" at dec_tps -0.04%. (t16 won +6.5% and was rejected for a 2-pair guard whose estimates were positive.)
 */
export function settleUncertain(res: ReturnType<typeof judgeGuard>, marginPct: number, bounds: Record<string, number> = {}): ReturnType<typeof judgeGuard> {
  if (res.verdict !== "uncertain" || !res.metrics.length) return res;
  const unsure = res.metrics.filter((m) => m.verdict === "uncertain");
  // Each metric against its own margin (a user-approved trade's loss bound, when larger); the worst relative to it.
  const room = (m: GuardMetricResult) => m.gainPct + Math.max(marginPct, bounds[m.metric] ?? 0);
  const worst = unsure.reduce((a, m) => (room(m) < room(a) ? m : a), unsure[0]);
  marginPct = Math.max(marginPct, bounds[worst.metric] ?? 0);
  if (!(worst.gainPct > -marginPct)) return { ...res, verdict: "regressed", detail: `${res.detail} (still uncertain after ${res.pairs} pairs, and ${worst.metric}'s estimate ${fmtPct(worst.gainPct)} is worse than the ${marginPct}% margin: rejected)` };
  return { ...res, verdict: "ok", detail: `${res.detail} (still uncertain after ${res.pairs} pairs, but every estimate is within the ${marginPct}% margin: passed)` };
}

/** A blind guard's result: pass or fail per metric, no numbers (lib/config.ts GuardRegime.blind). */
export function blindResult(res: ReturnType<typeof judgeGuard>, g: Pick<GuardRegime, "atLeastPct" | "marginPct">): ReturnType<typeof judgeGuard> {
  const pass = (m: GuardMetricResult) => m.verdict !== "regressed" && !(m.metric in (g.atLeastPct ?? {}) && !(m.gainPct >= g.atLeastPct![m.metric]));
  const metrics = res.metrics.map((m) => ({ metric: m.metric, gainPct: Number.NaN, lowPct: Number.NaN, highPct: Number.NaN, verdict: pass(m) ? ("ok" as const) : ("regressed" as const) }));
  const detail = `blind: ${metrics.map((m) => `${m.metric} ${m.verdict === "ok" ? "PASS" : "FAIL"}`).join(", ")} (${res.pairs} pairs; margin ${g.marginPct}%)`;
  return { ...res, metrics, detail };
}

/**
 * Effective guard regime for a trial: on `fix: true` trials, replace strict 0% `atLeastPct` floors with the normal
 * `marginPct` noise-floor guard (unless `atLeastPctOnFix` explicitly sets a bar), keeping `atLeastPct` for non-fix trials.
 */
export function effectiveGuardForTrial(g: GuardRegime, isFix: boolean): GuardRegime {
  if (!isFix || !g.atLeastPct) return g;
  if (g.atLeastPctOnFix && typeof g.atLeastPctOnFix === "object") return { ...g, atLeastPct: g.atLeastPctOnFix };
  const { atLeastPct: _drop, ...rest } = g;
  return rest;
}

/**
 * Guards cheapest first (by past seconds per pair; a guard with no history keeps its configured place after the known
 * ones), so a failing guard stops the trial before the expensive ones run.
 */
export function orderGuards<G extends { name: string }>(guards: G[], costs: Record<string, number> = {}): G[] {
  return guards.map((g, i) => ({ g, i, c: costs[g.name] ?? Number.POSITIVE_INFINITY })).sort((a, b) => a.c - b.c || a.i - b.i).map((x) => x.g);
}

/** Median seconds per pair of each guard, from earlier trials' ledger rows (their `guards` field). */
export function guardCosts(rows: Array<{ guards?: Array<{ name: string; pairs: number; seconds?: number }> }>, recent = 30): Record<string, number> {
  const per: Record<string, number[]> = {};
  for (const r of rows.slice(-recent)) for (const g of r.guards ?? []) if (g.seconds && g.pairs > 0) (per[g.name] ??= []).push(g.seconds / g.pairs);
  return Object.fromEntries(Object.entries(per).map(([k, v]) => [k, [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]]));
}

/**
 * Run the guards cheapest first (costs: seconds per pair, guardCosts): escalate an uncertain one up to
 * measure.guardMaxPairs, then settle it. Stops at the first guard that is not ok: the trial is lost either way.
 */
export async function runGuards(
  md: MeasureDeps & {
    runCommand: (command: string, pkg: string, pair?: number, envExtra?: Record<string, string>) => Promise<{ ok: true; metrics: Record<string, number> } | { ok: false; detail: string }>;
    openWarm?: (g: GuardRegime) => Promise<WarmPair | undefined>;
  },
  cfg: LoomConfig,
  champPkg: string,
  trialPkg: string,
  floors: Record<string, number> = {},
  costs: Record<string, number> = {},
  /** Stop between pairs (trial.spread: another guard of this trial failed on another machine). */
  stop?: () => boolean,
): Promise<GuardResult[]> {
  const out: GuardResult[] = [];
  const guards = orderGuards(cfg.measure.guards, costs);
  for (const [gi, g] of guards.entries()) {
    const t0 = Date.now();
    const max0 = Math.max(g.pairs, cfg.measure.guardMaxPairs);
    let gWarm: WarmPair | undefined;
    if (warmEnabledForGuard(cfg, g) && md.openWarm) {
      gWarm = await md.openWarm(g).catch(() => undefined);
    }
    try {
      const gmd: MeasureDeps = {
        ...md,
        runPerf: (pkg: string, arm, pair?: number) => md.runCommand(g.command, pkg, pair, gWarm ? { LOOM_PERF_URL: gWarm.urls[arm] } : undefined),
        onRun: md.onRun && ((r) => md.onRun!({ ...r, guard: g.name, guardIndex: gi + 1, guards: guards.length, maxPairs: max0 })),
      };
      let rounds: Round[] = [];
      let res: ReturnType<typeof judgeGuard> | undefined;
      const remeasured = new Set<number>();
      const max = Math.max(g.pairs, cfg.measure.guardMaxPairs);
      const steps: number[] = [];
      for (let n = guardPairs(g, floors, cfg.measure.looks.at(-1) ?? 10, max); ; n = Math.min(max, n * 2)) {
        steps.push(n);
        if (n >= max) break;
      }
      for (const n of steps) {
        if (stop?.()) {
          out.push({ name: g.name, verdict: "error", pairs: rounds.length, metrics: [], detail: "cancelled: another guard of this trial failed", seconds: (Date.now() - t0) / 1000 });
          return out;
        }
        const more = await runRounds(gmd, champPkg, trialPkg, n - rounds.length, rounds.length);
        if (!more.ok) {
          out.push({ name: g.name, verdict: "error", pairs: rounds.length, metrics: [], detail: more.detail, failedArm: more.arm, seconds: (Date.now() - t0) / 1000 });
          return out;
        }
        rounds = [...rounds, ...more.rounds];
        const gm = g.metrics?.length ? g.metrics : Object.keys(rounds[0]?.trial ?? {}).filter((k) => !/^(ready_s|prompt_tokens)$/.test(k));
        for (const i of outlierRounds(rounds, cfg, cfg.measure.outlierPct, gm)) {
          if (remeasured.size >= cfg.measure.maxRemeasure || remeasured.has(i)) continue;
          const again = await runRounds(gmd, champPkg, trialPkg, 1, i);
          if (!again.ok) break;
          remeasured.add(i);
          rounds = rounds.map((r, j) => (j === i ? again.rounds[0] : r));
        }
        res = judgeGuard(g, rounds, cfg);
        if (res.verdict !== "uncertain") break;
      }
      const ext = cfg.measure.guardExtendPairs ?? 0;
      if (res?.verdict === "uncertain" && ext > rounds.length && res.metrics.some((m) => m.verdict === "uncertain" && m.gainPct < -g.marginPct / 2)) {
        const more = await runRounds(gmd, champPkg, trialPkg, ext - rounds.length, rounds.length);
        if (!more.ok) {
          out.push({ name: g.name, verdict: "error", pairs: rounds.length, metrics: [], detail: more.detail, failedArm: more.arm, seconds: (Date.now() - t0) / 1000 });
          return out;
        }
        const before = rounds.length;
        rounds = [...rounds, ...more.rounds];
        res = judgeGuard(g, rounds, cfg);
        res = { ...res, detail: `${res.detail} (extended from ${before} to ${rounds.length} pairs: an estimate was worse than half the ${g.marginPct}% margin)` };
      }
      res = settleUncertain(res!, g.marginPct, cfg.measure.approvedTrade?.losses);
      const short = Object.entries(g.atLeastPct ?? {}).flatMap(([k, min]) => res!.metrics.filter((m) => m.metric === k && !(m.gainPct >= min)).map((m) => ({ m, min })));
      if (res.verdict === "ok" && short.length) res = { ...res, verdict: "regressed", detail: `${res.detail} (${short.map(({ m, min }) => `${m.metric} ${fmtPct(m.gainPct)} is under its ${min}% bar`).join("; ")})` };
      if (g.blind) res = blindResult(res, g);
      out.push({ name: g.name, ...res, seconds: (Date.now() - t0) / 1000 });
      if (res.verdict !== "ok") break;
    } finally {
      await gWarm?.close();
    }
  }
  return out;
}

export function formatGuards(results: GuardResult[], margins: Record<string, number>): string {
  return results.map((r) => `guard ${r.name} (margin ${margins[r.name]}%, ${r.pairs} pairs): ${r.verdict.toUpperCase()}: ${r.detail}`).join("\n");
}
