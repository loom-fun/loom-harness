/**
 * The ranker: which candidate (an open lead or an untried idea of the agent's own) gives the most per trial.
 *
 * From the research (docs/architecture.md): an LLM choosing freely was worse than a bandit (KernelBand ablation,
 * 0.97x), and LLM judges of ideas are near chance; LLMs are useful as speedup forecasters over binned outcomes
 * (GPU Forecasters, arXiv 2605.31464). So the ranker model (Opus, read-only on the workspace) only forecasts, per
 * candidate: a distribution over gain bins, P(success here), the trials it will take, its lever class. The harness
 * scores: E[gain], capped at the opportunity map's bound for that lever, x P / trials, plus a UCB bonus for lever
 * classes tried little. Every forecast is checked against the measured result (calibration), and the misses go
 * back into the next ranking's prompt.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import type { Candidate } from "./creativity.ts";
import { leadStates } from "./leads.ts";
import { type Ledger, type LedgerEntry, rowIdeas } from "./ledger.ts";
import { type LeverClass, type Opportunity, boundFor, formatOpportunities } from "./opportunity.ts";
import { parseJson } from "./scout.ts";
import { readState } from "./state.ts";

/** Gain bins, percent on the metric: below 0, 0-2, 2-5, 5-15, 15-30, above 30; midpoints for the expectation. */
export const BINS = ["<0", "0-2", "2-5", "5-15", "15-30", ">30"] as const;
const MID = [-2, 1, 3.5, 10, 22, 40];

export interface Forecast {
  ts: string;
  id: string;
  lever: LeverClass;
  metric: string;
  /** Probabilities per bin, in BINS order. */
  bins: number[];
  /** P(it builds, passes the gates and stays exact here). */
  p: number;
  /** Expected trials to get it right. */
  trials: number;
  why: string;
}

const file = (stateDir: string) => path.join(stateDir, "forecasts.jsonl");

export function readForecasts(stateDir: string): Forecast[] {
  try {
    return fs.readFileSync(file(stateDir), "utf-8").split("\n").filter((l) => l.trim()).flatMap((l) => {
      try {
        return [JSON.parse(l) as Forecast];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** The latest forecast per candidate. */
export function latestForecasts(stateDir: string): Map<string, Forecast> {
  const out = new Map<string, Forecast>();
  for (const f of readForecasts(stateDir)) out.set(f.id, f);
  return out;
}

export const expectedPct = (f: Pick<Forecast, "bins">) => f.bins.reduce((a, p, i) => a + p * MID[i], 0);

/** Validate and store a ranking answer; returns how many forecasts were kept and what was refused. */
export function storeForecasts(stateDir: string, answer: string, known: Set<string>, now = new Date()): { stored: string[]; refused: string[] } {
  const j = parseJson(answer) as { forecasts?: unknown[] } | unknown[] | undefined;
  const list = (Array.isArray(j) ? j : (j as { forecasts?: unknown[] })?.forecasts) ?? [];
  const stored: string[] = [];
  const refused: string[] = [];
  const levers = new Set(["kernel", "acceptance", "overhead", "prefill", "other"]);
  for (const x of list as Array<Record<string, any>>) {
    const id = String(x?.id ?? "");
    const bins = Array.isArray(x?.bins) ? x.bins.map(Number) : [];
    const sum = bins.reduce((a: number, b: number) => a + b, 0);
    if (!known.has(id)) refused.push(`${id || "?"}: not an open candidate`);
    else if (bins.length !== BINS.length || bins.some((b: number) => !(b >= 0)) || Math.abs(sum - 1) > 0.05) refused.push(`${id}: bins must be ${BINS.length} probabilities summing to 1`);
    else {
      const f: Forecast = {
        ts: now.toISOString(),
        id,
        lever: levers.has(x.lever) ? x.lever : "other",
        metric: typeof x.metric === "string" ? x.metric : "dec_tps",
        bins: bins.map((b: number) => b / sum),
        p: Math.min(1, Math.max(0, Number(x.p ?? x.pSuccess ?? 0.3))),
        trials: Math.max(1, Number(x.trials ?? 1)),
        why: String(x.why ?? "").slice(0, 300),
      };
      fs.mkdirSync(stateDir, { recursive: true });
      fs.appendFileSync(file(stateDir), JSON.stringify(f) + "\n");
      stored.push(id);
    }
  }
  return { stored, refused };
}

/** UCB bonus per lever class from the trials run so far (rewards: the measured gain of kept trials, as a fraction). */
/** The lever class of a trial no idea or lead was attributed to, from what it touched: a prefill focus, drafter
 * kernels (acceptance), or other kernels. Unknown otherwise. */
export function inferLever(r: { focus?: string; kernels?: string[] }): LeverClass | undefined {
  if (r.focus && /^pf\d+k/.test(r.focus)) return "prefill";
  if (r.kernels?.some((k) => /(^|_)(dsp|draft|mtp)/.test(k))) return "acceptance";
  return r.kernels?.length ? "kernel" : undefined;
}

export function leverBonus(ledger: Ledger, stateDir: string, c: number): Map<LeverClass, number> {
  const fc = latestForecasts(stateDir);
  const leads = leadStates(stateDir);
  const rows = ledger.query({ kind: "variant" }).filter((r) => r.verdict && !r.verdict.startsWith("baseline"));
  const n = new Map<LeverClass, number>();
  for (const r of rows) {
    const ids = [...(r.lead ? [r.lead] : []), ...rowIdeas(r)];
    const lever = (ids.map((id) => fc.get(id)?.lever ?? leads.get(id)?.lead.lever).find(Boolean) as LeverClass | undefined) ?? inferLever(r);
    if (lever) n.set(lever, (n.get(lever) ?? 0) + 1);
  }
  const total = rows.length + 1;
  const out = new Map<LeverClass, number>();
  for (const l of ["kernel", "acceptance", "overhead", "prefill", "other"] as LeverClass[]) out.set(l, c * Math.sqrt(Math.log(total + 1) / ((n.get(l) ?? 0) + 1)) / 100);
  return out;
}

/** A forecast-based score (in units of expected fraction gained per trial), or undefined without a forecast. */
export function forecastScore(f: Forecast | undefined, map: Opportunity[], bonus: Map<LeverClass, number>): { score: number; why: string } | undefined {
  if (!f) return undefined;
  const e = expectedPct(f);
  const bound = boundFor(map, f.lever);
  const capped = bound !== undefined ? Math.min(e, bound) : e;
  const b = bonus.get(f.lever) ?? 0;
  return {
    score: (Math.max(capped, 0) / 100) * (f.p / f.trials) + b,
    why: `forecast E[gain] ${e.toFixed(1)}%${bound !== undefined && e > bound ? ` capped at the ${f.lever} bound ${bound.toFixed(0)}%` : ""} on ${f.metric}, P ${f.p.toFixed(2)}, ~${f.trials} trial${f.trials > 1 ? "s" : ""}${b ? `, explore +${(b * 100).toFixed(1)}` : ""}: ${f.why}`,
  };
}

/* ------------------------------------------------------------------------------------------ */
/* calibration                                                                                  */

export interface Calibration {
  n: number;
  /** Spearman rank correlation of forecast E[gain] with the measured gain. */
  rho?: number;
  meanAbsErr?: number;
  misses: string[];
}

const ranks = (xs: number[]) => {
  const idx = xs.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array(xs.length);
  idx.forEach(([, i], k) => (r[i] = k));
  return r as number[];
};

/** Forecasts made before a trial against what that trial measured on the forecast's metric. */
export function calibration(ledger: Ledger, stateDir: string, last = 20): Calibration {
  const all = readForecasts(stateDir);
  const pairs: Array<{ id: string; f: number; m: number; label: string }> = [];
  for (const r of ledger.query({ kind: "variant" })) {
    const ids = [...(r.lead ? [r.lead] : []), ...rowIdeas(r)];
    for (const id of ids) {
      const f = all.filter((x) => x.id === id && x.ts <= r.ts).at(-1);
      const m = measuredPct(r, f?.metric);
      if (f && m !== undefined) pairs.push({ id, f: expectedPct(f), m, label: r.label ?? r.id });
    }
  }
  const p = pairs.slice(-last);
  if (!p.length) return { n: 0, misses: [] };
  const rf = ranks(p.map((x) => x.f));
  const rm = ranks(p.map((x) => x.m));
  const n = p.length;
  const rho = n >= 3 ? 1 - (6 * rf.reduce((a, r, i) => a + (r - rm[i]) ** 2, 0)) / (n * (n * n - 1)) : undefined;
  const misses = p.filter((x) => Math.abs(x.f - x.m) > 3).slice(-6).map((x) => `${x.id} (${x.label}): forecast ${x.f.toFixed(1)}%, measured ${x.m.toFixed(1)}%`);
  return { n, rho, meanAbsErr: p.reduce((a, x) => a + Math.abs(x.f - x.m), 0) / n, misses };
}

/** The measured gain of a trial on a metric, from its stored rounds (or undefined). */
function measuredPct(r: LedgerEntry, metric = "dec_tps"): number | undefined {
  const rs = (r.rounds ?? []).filter((x) => x.c[metric] > 0 && x.t[metric] > 0);
  if (!rs.length) return undefined;
  const m = rs.reduce((a, x) => a + Math.log(x.t[metric] / x.c[metric]), 0) / rs.length;
  return (Math.exp(m) - 1) * 100;
}

/**
 * How much the forecasts count against the profile-based prior (0..1). Starts at 0.7 and moves toward the measured
 * rank correlation (negative counts as 0) as forecast/trial pairs accumulate, with the start worth 6 pairs: at
 * rho -0.8 over 4 pairs, 0.42; over 20 pairs, 0.16. A forecaster that ranks backwards stops steering the queue.
 */
export function forecastTrust(c: Calibration, prior = 0.7, priorPairs = 6): number {
  if (c.rho === undefined) return prior;
  return (priorPairs * prior + c.n * Math.max(0, c.rho)) / (priorPairs + c.n);
}

export const formatCalibration = (c: Calibration) =>
  c.n ? `ranker forecasts: ${c.n} checked against trials${c.rho !== undefined ? `, rank correlation ${c.rho.toFixed(2)}` : ""}, mean error ${c.meanAbsErr!.toFixed(1)} points; forecasts weigh ${(forecastTrust(c) * 100).toFixed(0)}% against the profile prior` : "ranker forecasts: none checked against a trial yet";

/* ------------------------------------------------------------------------------------------ */
/* the ranking request                                                                          */

export const RANKER_ROLE =
  "You forecast the end-to-end effect of candidate optimizations for an LLM inference engine's GPU kernels, so the most valuable ones are tried first. You can read the workspace (kernels, generators, notes). Be calibrated, not hopeful: most changes give 0-2%, many fail to build or break exactness, and published gains rarely transfer in full. An algorithmic change (draft acceptance, fewer tokens' work, skipped dispatches) can beat any single kernel; a kernel already near its bandwidth roofline has little left.";

export function rankerQuestion(cfg: LoomConfig, ledger: Ledger, map: Opportunity[], cands: Candidate[], cal: Calibration): string {
  const st = readState(cfg.stateDir);
  const leads = leadStates(cfg.stateDir);
  const notes = new Map(ledger.notes(["idea"]).map((n) => [n.id, n]));
  const recent = ledger.query({ kind: "variant", limit: 15 }).map((r) => `- ${r.label}: ${(r.verdict ?? "").slice(0, 80)}${r.lead ? ` [lead ${r.lead}]` : ""}${rowIdeas(r).length ? ` [ideas ${rowIdeas(r).join(",")}]` : ""}${r.hypothesis ? `: ${r.hypothesis.slice(0, 120)}` : ""}`);
  const card = (c: Candidate) => {
    if (c.kind === "lead") {
      const l = leads.get(c.id)?.lead;
      return `### lead ${c.id}: ${l?.title}\n${l?.idea}${l?.mechanism ? `\nwhy: ${l.mechanism}` : ""}${l?.preconditions ? `\nneeds: ${l.preconditions}` : ""}${l?.evidence ? `\nreported: ${l.evidence}` : ""}${l?.expectedGain ? `\ncard's own estimate: ${JSON.stringify(l.expectedGain)}` : ""}${l?.hotspot ? `\ntargets: ${l.hotspot}` : ""}`;
    }
    const n = notes.get(c.id);
    return `### idea ${c.id} (the agent's own)${n?.target ? ` [${n.target}]` : ""}\n${n?.text ?? c.title}`;
  };
  return [
    `Champion ${st.champion?.label}: ${Object.entries(st.champion?.metrics ?? {}).map(([k, v]) => `${k}=${Number(v).toFixed(2)}`).join(" ")}${st.targets ? `\nTargets: ${Object.entries(st.targets).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}`,
    "",
    formatOpportunities(map, 12),
    "",
    "Recent trials (newest last):",
    ...recent,
    "",
    formatCalibration(cal),
    ...(cal.misses.length ? ["Your recent misses (learn from them):", ...cal.misses.map((m) => `- ${m}`)] : []),
    "",
    "Candidates:",
    ...cands.map(card),
    "",
    `For EVERY candidate above, forecast its end-to-end effect on its main metric if implemented well here. Reply with JSON only: {"forecasts": [{"id": "...", "lever": "kernel|acceptance|overhead|prefill|other", "metric": "dec_tps|code_tps|pf8k_tps|...", "bins": [p(<0%), p(0-2%), p(2-5%), p(5-15%), p(15-30%), p(>30%)], "p": <probability it builds, passes the gates and stays bit-exact here>, "trials": <expected trials to get it right>, "why": "<one sentence: the mechanism and what limits it here>"}]}. Bins sum to 1. No forecast may exceed its lever's bound in the opportunity map.`,
  ].join("\n");
}

/**
 * When to rank, and what (cost_savings_20261125.md item 4): the ranker re-forecast the same 25 candidates every 30 min,
 * because any new candidate made the whole set due. Now: new candidates (never forecast and never sent) are ranked on
 * their own; the whole set only when the champion changed or everyH passed (the backstop that keeps forecasts fresh).
 */
export function rankPlan<C extends { id: string }>(
  all: C[],
  forecast: ReadonlySet<string> | Map<string, unknown>,
  champion: string | undefined,
  memo: { lastRankMs?: number; lastFullRankMs?: number; rankChampion?: string; rankTried?: string[] },
  now: number,
  r: { everyH: number; minIntervalMin: number; maxCandidates: number },
): { cands: C[]; full: boolean; why: string } | undefined {
  if (!all.length || now - (memo.lastRankMs ?? 0) < r.minIntervalMin * 60_000) return undefined;
  const has = (id: string) => (forecast instanceof Map ? forecast.has(id) : forecast.has(id));
  const tried = new Set(memo.rankTried ?? []);
  const unforecast = all.filter((c) => !has(c.id));
  const fresh = unforecast.filter((c) => !tried.has(c.id));
  const lastFull = memo.lastFullRankMs ?? memo.lastRankMs ?? 0;
  const why = memo.rankChampion !== champion ? `the champion is now ${champion}` : now - lastFull >= r.everyH * 3_600_000 ? `${r.everyH} h since the last full ranking` : undefined;
  if (why) return { cands: [...unforecast, ...all.filter((x) => has(x.id))].slice(0, r.maxCandidates), full: true, why };
  if (fresh.length) return { cands: fresh.slice(0, r.maxCandidates), full: false, why: `${fresh.length} new candidate(s)` };
  return undefined;
}
