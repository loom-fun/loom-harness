/**
 * Did the change work as intended, and did it stay exact? A tok/s verdict alone cannot say: the Inkling run's t3 was
 * billed as lossless but dropped code acceptance 0.56 -> 0.43 (the verdict blamed dec_tps), and t12's mechanism never
 * switched on (only the overseer noticed). So every trial can declare what should happen, and the verdict opens with
 * what did, before any throughput number:
 *
 *   dispatched   kernels that must run in the candidate's profile (absent: "did not engage")
 *   predict      probes and the direction they should move: a measured metric (dec_acc, pf8k_tps), "dispatches" (per
 *                step), "family:<name>" (ms per step) or "kernel:<name>" (ms per step). Did not move: "did not
 *                engage"; moved the other way: "mechanism falsified"; as predicted: "mechanism confirmed".
 *
 * Exactness: runs are seeded, so an exact change decodes the same tokens and cannot move draft acceptance. Acceptance
 * that moves without a prediction says "not bit-identical" (or a changed drafter: then predict it).
 */

import type { Analysis } from "./profile.ts";
import type { Round } from "./measure.ts";
import type { PairedComparison } from "./stats.ts";

export interface Prediction {
  probe: string;
  expect: "up" | "down" | "same";
  /** Expected size of the move, percent (informational, and the threshold for "same"). */
  pct?: number;
}

export interface ProfileSide {
  analysis: Analysis;
  kernels: Array<{ name: string; count: number; totalMs: number }>;
}

export interface MechanismInput {
  predict?: Prediction[];
  dispatched?: string[];
  rounds: Round[];
  comparisons?: Record<string, PairedComparison>;
  cand?: ProfileSide;
  champ?: ProfileSide;
  /** A profile move smaller than this percent is noise (cfg.profile.shiftPct). */
  shiftPct: number;
}

export interface MechanismResult {
  /** The verdict's opening lines, most important first. */
  lines: string[];
  engaged?: boolean;
  exact?: boolean;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const sd = (xs: number[]) => (xs.length < 2 ? 0 : Math.sqrt(xs.reduce((a, x) => a + (x - mean(xs)) ** 2, 0) / (xs.length - 1)));
const f3 = (x: number) => Number(x.toFixed(3)).toString();

/** A measured metric's two arms over the rounds, and whether it moved beyond its own spread. */
function metricMove(rounds: Round[], k: string, comparisons?: Record<string, PairedComparison>, absFloor = 0) {
  const a = rounds.map((r) => r.champ[k]).filter((v) => v !== undefined);
  const b = rounds.map((r) => r.trial[k]).filter((v) => v !== undefined);
  if (!a.length || !b.length) return undefined;
  const ca = mean(a);
  const cb = mean(b);
  const c = comparisons?.[k];
  // A compared metric moved if its interval excludes zero; an uncompared one (acceptance) if the arms differ by more
  // than three times their spread and the absolute floor.
  const moved = c ? c.ciLowPct > 0 || c.ciHighPct < 0 : Math.abs(cb - ca) > Math.max(absFloor, 3 * Math.max(sd(a), sd(b)));
  return { from: ca, to: cb, moved, pct: ca ? ((cb - ca) / Math.abs(ca)) * 100 : 0 };
}

const has = (side: ProfileSide | undefined, kernel: string) => side?.kernels.some((k) => k.count > 0 && (k.name === kernel || k.name.startsWith(kernel))) ?? false;

/** The value of a profile probe on one side, per step where the profile has steps. */
function profileValue(side: ProfileSide | undefined, probe: string): number | undefined {
  if (!side) return undefined;
  const a = side.analysis;
  if (probe === "dispatches") return a.dispatchesPerStep;
  const per = (ms: number) => (a.steps ? ms / a.steps : ms);
  if (probe.startsWith("family:")) {
    const f = a.families.find((x) => x.name === probe.slice(7));
    return f ? (f.msPerStep ?? f.ms) : undefined;
  }
  if (probe.startsWith("kernel:")) {
    const name = probe.slice(7);
    const ks = side.kernels.filter((k) => k.name === name || k.name.startsWith(name));
    return ks.length ? per(ks.reduce((s, k) => s + k.totalMs, 0)) : 0;
  }
  return undefined;
}

export function judgeMechanism(m: MechanismInput): MechanismResult {
  const lines: string[] = [];
  let engaged: boolean | undefined;
  let exact: boolean | undefined;

  // 1. Expected kernels actually dispatched.
  if (m.dispatched?.length && m.cand) {
    const missing = m.dispatched.filter((k) => !has(m.cand, k));
    engaged = !missing.length;
    if (missing.length) lines.push(`did not engage: ${missing.join(", ")} never dispatched in the candidate's profile`);
  }

  // 2. Predictions.
  const predictedAcc = new Set<string>();
  for (const p of m.predict ?? []) {
    if (/_acc$/.test(p.probe)) predictedAcc.add(p.probe);
    let from: number | undefined;
    let to: number | undefined;
    let moved: boolean;
    let pct: number;
    const isProfile = p.probe === "dispatches" || p.probe.startsWith("family:") || p.probe.startsWith("kernel:");
    if (isProfile) {
      from = profileValue(m.champ, p.probe);
      to = profileValue(m.cand, p.probe);
      if (from === undefined || to === undefined) {
        lines.push(`${p.probe}: not measured (no profile for both arms, or no such ${p.probe.split(":")[0]})`);
        continue;
      }
      pct = from ? ((to - from) / Math.abs(from)) * 100 : to ? 100 : 0;
      // Dispatch counts are exact: any change is a change. Times need to clear the profile's noise.
      moved = p.probe === "dispatches" ? Math.abs(to - from) >= 0.5 : Math.abs(pct) >= Math.max(m.shiftPct, p.expect === "same" ? (p.pct ?? 0) : 0);
    } else {
      const mv = metricMove(m.rounds, p.probe, m.comparisons, /_acc$/.test(p.probe) ? 0.01 : 0);
      if (!mv) {
        lines.push(`${p.probe}: not measured in the paired rounds`);
        continue;
      }
      ({ from, to, moved, pct } = mv);
    }
    const shown = `${p.probe} ${f3(from!)} -> ${f3(to!)} (${pct >= 0 ? "+" : ""}${pct.toFixed(1)}%, predicted ${p.expect}${p.pct !== undefined ? ` ${p.pct}%` : ""})`;
    if (p.expect === "same") {
      if (moved) lines.push(`mechanism falsified: ${shown}`);
      else lines.push(`mechanism confirmed: ${shown}`);
    } else if (!moved) {
      engaged = false;
      lines.push(`did not engage: ${shown}`);
    } else if ((pct > 0) === (p.expect === "up")) {
      engaged ??= true;
      lines.push(`mechanism confirmed: ${shown}`);
    } else lines.push(`mechanism falsified: ${shown}`);
  }

  // 3. Exactness: acceptance moved without a prediction.
  const accKeys = new Set(m.rounds.flatMap((r) => Object.keys(r.trial)).filter((k) => /_acc$/.test(k)));
  const broken: string[] = [];
  for (const k of accKeys) {
    if (predictedAcc.has(k)) continue;
    const mv = metricMove(m.rounds, k, undefined, 0.01);
    if (mv?.moved) broken.push(`${k} ${f3(mv.from)}->${f3(mv.to)}`);
  }
  if (accKeys.size) exact = !broken.length;
  // Exactness first: a change that is not exact is wrong whatever its speed.
  if (broken.length) lines.unshift(`not bit-identical: ${broken.join(", ")} (seeded runs of an exact change decode the same tokens; if the drafter changed on purpose, predict its acceptance)`);
  return { lines, engaged, exact };
}

/** Parse "probe:up", "probe:down:5", "family:MoE gate/up:down" (the last field is the direction, or the size). */
export function parsePrediction(s: string): Prediction | undefined {
  const parts = s.split(":");
  let pct: number | undefined;
  if (parts.length >= 3 && /^-?\d+(\.\d+)?$/.test(parts.at(-1)!)) pct = Number(parts.pop());
  const expect = parts.pop();
  if (expect !== "up" && expect !== "down" && expect !== "same") return undefined;
  const probe = parts.join(":");
  return probe ? { probe, expect, ...(pct !== undefined ? { pct } : {}) } : undefined;
}
