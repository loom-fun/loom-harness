/**
 * Measuring a candidate against the champion, and deciding what the numbers say.
 *
 * Rounds are interleaved: each round measures both arms, and the order alternates (A B, B A, A B, ...), so slow
 * drift lands on both arms. The decision is paired, per round (see comparePaired). A round whose two arms
 * started at clearly different temperatures is dropped, because this APU's clocks and memory behavior depend
 * on temperature and CPU activity.
 */

import type { LoomConfig } from "./config.ts";
import { type Probe, waitCool } from "./gpu.ts";
import { type PairedComparison, comparePaired, higherIsBetter } from "./stats.ts";

export interface Round {
  champ: Record<string, number>;
  trial: Record<string, number>;
  tempChamp?: number;
  tempTrial?: number;
  /** When the round started (ISO), so drift over time can be seen afterwards. */
  at?: string;
}

export type PerfResult = { ok: true; metrics: Record<string, number> } | { ok: false; detail: string; full?: string };

export interface MeasureDeps {
  cfg: LoomConfig;
  probe: Probe;
  sleep: (ms: number) => Promise<void>;
  /** Run the perf command for a package (in arm `arm` of the round) and return its metrics. */
  runPerf: (pkg: string, arm: "champ" | "trial", pair?: number) => Promise<PerfResult>;
  /** Called before each run (e.g. to wait while a box build holds the CPU). */
  beforeRun?: () => Promise<void>;
  /** Called as each run starts, for progress: pair `pair` of `pairs` planned so far, run 1 or 2 of the pair. */
  onRun?: (r: RunProgress) => void;
}

export interface RunProgress {
  pair: number;
  pairs: number;
  run: 1 | 2;
  arm: "champ" | "trial";
  /** Guards: which one, its position, and how far its pairs can extend while undecided. */
  guard?: string;
  guardIndex?: number;
  guards?: number;
  maxPairs?: number;
}

/**
 * One line of progress for status: the guard (if any), the pair, and the time left at the mean duration of the runs
 * so far in this stage or guard (`runMs`). Counts the current run as left.
 */
export function progressText(r: RunProgress, runMs: number[]): string {
  const g = r.guard ? `${r.guard} (guard ${r.guardIndex}/${r.guards}): ` : "";
  const ext = r.maxPairs && r.maxPairs > r.pairs ? ` (up to ${r.maxPairs} if undecided)` : "";
  const avg = runMs.length ? runMs.reduce((a, b) => a + b, 0) / runMs.length : undefined;
  const left = (r.pairs - r.pair) * 2 + (3 - r.run);
  const eta = avg === undefined ? "" : `, ~${Math.max(1, Math.round((left * avg) / 60_000))} min left${r.guard && (r.guardIndex ?? 0) < (r.guards ?? 0) ? " in this guard" : ""}`;
  return `${g}pair ${r.pair}/${r.pairs}${ext}, ${r.arm} run${eta}`;
}

/** An onRun that times successive runs (a new guard starts a new clock) and reports each run's progress line. */
export function progressTracker(report: (text: string) => void, now = () => Date.now()): (r: RunProgress) => void {
  let last: number | undefined;
  let key: string | undefined;
  let runMs: number[] = [];
  return (r) => {
    const t = now();
    const k = r.guard ?? "";
    if (k !== key) {
      key = k;
      runMs = [];
      last = undefined;
    }
    if (last !== undefined) runMs.push(t - last);
    last = t;
    report(progressText(r, runMs));
  };
}

/**
 * Run `count` rounds. `firstIndex` is the global round number of the first one, so that ABBA alternation
 * continues correctly when more rounds are added later.
 */
export async function runRounds(d: MeasureDeps, champPkg: string, trialPkg: string, count: number, firstIndex: number): Promise<{ ok: true; rounds: Round[] } | { ok: false; detail: string; full?: string; arm?: "champ" | "trial" }> {
  const out: Round[] = [];
  for (let i = 0; i < count; i++) {
    const order: Array<"champ" | "trial"> = (firstIndex + i) % 2 === 1 ? ["trial", "champ"] : ["champ", "trial"];
    const round: Round = { champ: {}, trial: {}, at: new Date().toISOString() };
    for (const [ri, arm] of order.entries()) {
      d.onRun?.({ pair: firstIndex + i + 1, pairs: firstIndex + count, run: ri === 0 ? 1 : 2, arm });
      const cool = await waitCool(d.probe, { maxC: d.cfg.thermal.maxStartC, timeoutS: d.cfg.thermal.timeoutS }, d.sleep);
      if (!cool.ok) return { ok: false, detail: `GPU stayed at ${cool.tempC}C after ${cool.waitedS}s; not measuring on a hot start` };
      await d.beforeRun?.();
      const temp = d.probe.tempC();
      const r = await d.runPerf(arm === "champ" ? champPkg : trialPkg, arm, firstIndex + i);
      // Which arm failed: the champion's own run failing is the harness's problem, not the candidate's.
      if (!r.ok) return { ...r, arm };
      round[arm] = r.metrics;
      if (arm === "champ") round.tempChamp = temp;
      else round.tempTrial = temp;
    }
    out.push(round);
  }
  return { ok: true, rounds: out };
}

/**
 * Rounds to measure again: those whose log ratio (trial/champion) on some decisive metric is more than `pct` percent
 * from the median ratio of all rounds. A real effect moves every round alike, so it stays near the median; a
 * transient slow run in one arm does not. Needs at least 3 rounds. Rounds where both arms were slow keep their ratio
 * and are not flagged (the paired comparison already cancels them).
 */
export function outlierRounds(rounds: Round[], cfg: LoomConfig, pct = cfg.measure.outlierPct, metrics?: string[]): number[] {
  if (rounds.length < 3 || !(pct > 0)) return [];
  const keys = new Set<string>();
  for (const r of rounds) for (const k of Object.keys(r.trial)) if (k in r.champ && !cfg.measure.ignore.includes(k)) keys.add(k);
  const primary = metrics?.length ? metrics.filter((k) => keys.has(k)) : cfg.measure.primary.length ? [...keys].filter((k) => cfg.measure.primary.includes(k)) : [...keys];
  const lim = Math.log(1 + pct / 100);
  const out = new Set<number>();
  for (const k of primary) {
    const ratios = rounds.map((r) => (r.champ[k] > 0 && r.trial[k] > 0 ? Math.log(r.trial[k] / r.champ[k]) : NaN));
    const ok = ratios.filter(Number.isFinite).sort((a, b) => a - b);
    if (ok.length < 3) continue;
    const med = ok[Math.floor(ok.length / 2)];
    ratios.forEach((x, i) => {
      if (Number.isFinite(x) && Math.abs(x - med) > lim) out.add(i);
    });
  }
  return [...out].sort((a, b) => a - b);
}

export type Decision = "better" | "worse" | "noise" | "inconclusive";

export interface Decided {
  verdict: Decision;
  comparisons: Record<string, PairedComparison>;
  pairs: number;
  dropped: number;
  /** One line saying why, naming the metric that decided. */
  reason: string;
  /** None of the primary metrics was measured: the benchmark cannot decide this trial (a configuration problem). */
  noPrimary?: boolean;
  /** A trade accepted under measure.tradeoff: the resolved gains and the resolved losses (percent, magnitude). */
  trade?: { gains: Array<{ metric: string; pct: number }>; losses: Array<{ metric: string; pct: number }>; approved?: string };
}

/** The pairs that count: rounds whose arms started within armDiffC of each other. */
export function usableRounds(rounds: Round[], armDiffC: number): { used: Round[]; dropped: number } {
  const used = rounds.filter((r) => r.tempChamp === undefined || r.tempTrial === undefined || Math.abs(r.tempChamp - r.tempTrial) <= armDiffC);
  return { used, dropped: rounds.length - used.length };
}

/** `up`: whether a metric is better higher (default by its name, lib/stats.ts); a recipe can name its own (lib/recipe.ts). */
export function decide(rounds: Round[], cfg: LoomConfig, confidence = 0.95, floors: Record<string, number> = {}, up: (metric: string) => boolean = higherIsBetter): Decided {
  const { used, dropped } = usableRounds(rounds, cfg.measure.armDiffC);
  const keys = new Set<string>();
  for (const r of used) for (const k of Object.keys(r.trial)) if (k in r.champ) keys.add(k);
  const ignore = new Set(cfg.measure.ignore);
  const primary = cfg.measure.primary.length ? new Set(cfg.measure.primary) : undefined;
  const comparisons: Record<string, PairedComparison> = {};
  for (const k of keys) {
    if (ignore.has(k)) continue;
    // Pooled rounds from an earlier trial carry only its primary metrics: compare each metric over the rounds that have it.
    const has = used.filter((r) => k in r.champ && k in r.trial);
    comparisons[k] = comparePaired(
      has.map((r) => r.champ[k]),
      has.map((r) => r.trial[k]),
      { floorPct: floors[k] ?? cfg.noiseFloorPct, higherIsBetter: up(k), confidence },
    );
  }
  const entries = Object.entries(comparisons);
  const isPrimary = (k: string) => !primary || primary.has(k);
  const describe = (k: string, c: PairedComparison) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]`;
  if (used.length < 3) {
    return { verdict: "inconclusive", comparisons, pairs: used.length, dropped, reason: `only ${used.length} usable round(s); ${dropped} dropped because the arms started more than ${cfg.measure.armDiffC}C apart (thermal drift)` };
  }
  // A clearly worse primary or throughput metric rejects; a diagnostic one (step time, acceptance) does not: drafting
  // that accepts more tokens per step makes each step longer while making decoding faster (seen on the lab machine:
  // +18% dec_tps, +64% code_tps, rejected for code_step_ms +12%).
  const vetoes = (k: string) => isPrimary(k) || /_tps$/.test(k);
  const worse = entries.find(([k, c]) => c.verdict === "worse" && vetoes(k));
  // measure.tradeoff: a resolved primary win can buy small resolved losses (every loss under maxLossPct, the best gain
  // at least ratio x the worst loss). Guards, the gate and the rest still judge the trial as usual.
  const tr = cfg.measure.tradeoff;
  // A trade the user approved for this trial's knob (measure.approvedTrades, matched by approvedTradeCfg): its named
  // gains must resolve at least so far, its named losses stay within their bounds, any other loss as measure.tradeoff.
  const at = cfg.measure.approvedTrade;
  if (worse && at) {
    const gain = (k: string, c: PairedComparison) => (up(k) ? c.deltaPct : -c.deltaPct);
    const losses = entries.filter(([k, c]) => c.verdict === "worse" && vetoes(k)).map(([k, c]) => ({ metric: k, pct: -gain(k, c) })).sort((a, b) => b.pct - a.pct);
    const named = losses.filter((l) => l.metric in at.losses);
    const others = losses.filter((l) => !(l.metric in at.losses));
    const gains = Object.keys(at.gains).map((m) => ({ metric: m, pct: comparisons[m] ? gain(m, comparisons[m]) : NaN }));
    const gainsOk = gains.length > 0 && gains.every((g) => comparisons[g.metric]?.verdict === "better" && g.pct >= at.gains[g.metric]);
    const namedOk = named.every((l) => l.pct <= at.losses[l.metric]);
    const best = Math.max(...gains.map((g) => g.pct));
    const othersOk = !others.length || (!!tr && tr.ratio > 0 && others.every((l) => l.pct < tr.maxLossPct) && best >= tr.ratio * others[0].pct);
    const openPrimary = !cfg.measure.anyPrimaryWins && entries.some(([k, c]) => isPrimary(k) && c.verdict === "inconclusive" && !(k in at.gains));
    if (gainsOk && namedOk && othersOk && !openPrimary) {
      const by = (m: string) => describe(m, comparisons[m]);
      return { verdict: "better", comparisons, pairs: used.length, dropped, trade: { gains: gains.sort((a, b) => b.pct - a.pct), losses, approved: at.name }, reason: `approved trade ${at.name}: ${gains.map((g) => by(g.metric)).join(", ")} for ${losses.map((l) => by(l.metric)).join(", ")} (gains >= ${Object.entries(at.gains).map(([m, p]) => `${m} +${p}%`).join(", ")}; losses <= ${Object.entries(at.losses).map(([m, p]) => `${m} -${p}%`).join(", ")})` };
    }
  }
  if (worse && tr && tr.ratio > 0) {
    const gain = (k: string, c: PairedComparison) => (up(k) ? c.deltaPct : -c.deltaPct);
    const gains = entries.filter(([k, c]) => isPrimary(k) && c.verdict === "better").map(([k, c]) => ({ metric: k, pct: gain(k, c) })).sort((a, b) => b.pct - a.pct);
    const losses = entries.filter(([k, c]) => c.verdict === "worse" && vetoes(k)).map(([k, c]) => ({ metric: k, pct: -gain(k, c) })).sort((a, b) => b.pct - a.pct);
    const openPrimary = !cfg.measure.anyPrimaryWins && entries.some(([k, c]) => isPrimary(k) && c.verdict === "inconclusive");
    if (gains.length && !openPrimary && losses.every((l) => l.pct < tr.maxLossPct) && gains[0].pct >= tr.ratio * losses[0].pct) {
      const by = (m: string) => describe(m, comparisons[m]);
      return { verdict: "better", comparisons, pairs: used.length, dropped, trade: { gains, losses }, reason: `trade: ${by(gains[0].metric)} for ${losses.map((l) => by(l.metric)).join(", ")} (gain >= ${tr.ratio}x the loss, every loss < ${tr.maxLossPct}%)` };
    }
  }
  if (worse) return { verdict: "worse", comparisons, pairs: used.length, dropped, reason: describe(...worse) };
  // A benchmark that reports none of the primary metrics (a long-context focus, say) could never be better: it would
  // end as noise whatever it measured. Say so instead.
  if (primary && entries.length && !entries.some(([k]) => primary.has(k))) {
    return { verdict: "inconclusive", comparisons, pairs: used.length, dropped, noPrimary: true, reason: `none of the primary metrics (${[...primary].join(", ")}) was measured; this benchmark reports ${entries.map(([k]) => k).join(", ")}: name this focus's own primary metrics in measure.focusPrimary` };
  }
  const unresolved = entries.find(([k, c]) => isPrimary(k) && c.verdict === "inconclusive");
  // A focus trial (measure.focusAnyWin): a resolved win on one focus primary decides; another focus primary that did
  // not resolve is not a loss (it is named in the reason). Clearly worse ones were refused above.
  const won = cfg.measure.anyPrimaryWins ? entries.find(([k, c]) => isPrimary(k) && c.verdict === "better") : undefined;
  if (won) {
    const open = entries.filter(([k, c]) => isPrimary(k) && c.verdict === "inconclusive").map(([k, c]) => `${k} unresolved (±${c.resolvablePct.toFixed(1)}%)`);
    return { verdict: "better", comparisons, pairs: used.length, dropped, reason: [describe(...won), ...open].join("; ") };
  }
  if (unresolved) return { verdict: "inconclusive", comparisons, pairs: used.length, dropped, reason: `${unresolved[0]} cannot be resolved better than ±${unresolved[1].resolvablePct.toFixed(1)}% with ${used.length} pairs (floor ${(floors[unresolved[0]] ?? cfg.noiseFloorPct).toFixed(2)}%)` };
  const better = entries.find(([k, c]) => isPrimary(k) && c.verdict === "better");
  if (better) return { verdict: "better", comparisons, pairs: used.length, dropped, reason: describe(...better) };
  const floorText = Object.keys(floors).length ? "its noise floor" : `±${cfg.noiseFloorPct}%`;
  return { verdict: "noise", comparisons, pairs: used.length, dropped, reason: entries.length ? `no metric moved beyond ${floorText} (${entries.map(([k, c]) => describe(k, c)).slice(0, 2).join("; ")})` : "no comparable metrics" };
}

/** Percent truncated toward zero at two decimals: a result is never reported better than it measured. */
// The epsilon keeps an exact 6% from printing as 5.99% because of floating-point error; real measurements are not affected.
export const trunc2 = (x: number): number => Math.trunc((x + Math.sign(x) * 1e-9) * 100) / 100;
export const fmtPct = (x: number): string => (Number.isFinite(x) ? `${trunc2(x) >= 0 ? "+" : ""}${trunc2(x).toFixed(2)}%` : "n/a");

/** Mean of each metric over the trial arm's usable rounds. */
export function meanMetrics(rounds: Round[], arm: "champ" | "trial"): Record<string, number> {
  const sums: Record<string, number[]> = {};
  for (const r of rounds) for (const [k, v] of Object.entries(r[arm])) (sums[k] ??= []).push(v);
  return Object.fromEntries(Object.entries(sums).map(([k, v]) => [k, v.reduce((a, b) => a + b, 0) / v.length]));
}

/**
 * The configuration a trial is measured under: with measure.focusPrimary for its focus, that focus's metrics are the
 * primary ones (they decide better, worse, noise and outliers). Unchanged otherwise.
 */
export function focusMeasureCfg(cfg: LoomConfig, focus: string | undefined): LoomConfig {
  const fp = focus ? cfg.measure.focusPrimary?.[focus] : undefined;
  if (!fp?.length) return cfg;
  const ignore = (cfg.measure.ignore ?? []).filter((k) => !fp.includes(k));
  return { ...cfg, measure: { ...cfg.measure, primary: [...fp], ignore, anyPrimaryWins: cfg.measure.focusAnyWin !== false } };
}

/** The largest gain, in percent in the "better" direction, among the primary metrics that are better. */
export function largestGainPct(d: Decided, cfg: LoomConfig): number {
  return largestGainMetric(d, cfg).gain;
}

function largestGainMetric(d: Decided, cfg: LoomConfig): { key?: string; gain: number } {
  let best = 0;
  let key: string | undefined;
  for (const [k, c] of Object.entries(d.comparisons)) {
    if (cfg.measure.primary.length && !cfg.measure.primary.includes(k)) continue;
    if (c.verdict !== "better") continue;
    const gain = higherIsBetter(k) ? c.deltaPct : -c.deltaPct;
    if (gain > best) {
      best = gain;
      key = k;
    }
  }
  return { key, gain: best };
}

/**
 * Does an opposite-order confirmation agree with the initial large win?
 *
 * Requires both measurements to be resolved wins (`second.verdict === "better"`, same sign, both clear the floor).
 * Accepts if either:
 *   1. `|gain2 - gain1| <= max(absTolPp, agreePct% of min(gain1, gain2))` (default `max(2pp, 25% of smaller)`), or
 *   2. Their 95% CIs on the deciding metric overlap.
 * (Previously `|gain2 - gain1| / gain1 <= 10%` rejected inkling2 t129's +13.16% then +11.81% — two same-sign
 * double-digit wins only 1.35pp apart.)
 */
export function confirmCheck(first: Decided, second: Decided, cfg: LoomConfig): { ok: boolean; gain1: number; gain2: number; tolPp: number; ciOverlap: boolean } {
  const m1 = largestGainMetric(first, cfg);
  const gain1 = m1.gain;
  const gain2 = second.verdict === "better" ? largestGainPct(second, cfg) : 0;
  const absTolPp = cfg.measure.confirm.absTolPp ?? 2;
  const relPct = cfg.measure.confirm.agreePct;
  const tolPp = Math.max(absTolPp, (relPct / 100) * Math.min(gain1, gain2));
  if (second.verdict !== "better" || gain1 <= 0 || gain2 <= 0) {
    return { ok: false, gain1, gain2, tolPp, ciOverlap: false };
  }
  let ciOverlap = false;
  if (m1.key) {
    const c1 = first.comparisons[m1.key];
    const c2 = second.comparisons[m1.key];
    if (c1 && c2 && c2.verdict === "better" && Number.isFinite(c1.ciLowPct) && Number.isFinite(c2.ciLowPct)) {
      const hi = higherIsBetter(m1.key);
      const [lo1, hi1] = hi ? [c1.ciLowPct, c1.ciHighPct] : [-c1.ciHighPct, -c1.ciLowPct];
      const [lo2, hi2] = hi ? [c2.ciLowPct, c2.ciHighPct] : [-c2.ciHighPct, -c2.ciLowPct];
      ciOverlap = lo1 <= hi2 && lo2 <= hi1;
    }
  }
  return { ok: Math.abs(gain2 - gain1) <= tolPp || ciOverlap, gain1, gain2, tolPp, ciOverlap };
}
