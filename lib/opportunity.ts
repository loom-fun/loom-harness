/**
 * The opportunity map: where the big levers are, before any idea exists. For each class of lever, an upper bound on
 * the end-to-end gain from the champion's own measurements, so research aims at the largest and the ranking can
 * tell a 1% kernel tweak from a 50% algorithmic change (the Inkling run buried a +15-25% drafting lead because the
 * ranking only saw kernel time).
 *
 *   kernel family   share of GPU time x gap to its bandwidth roofline (where known; else half the share)
 *   acceptance      tokens per verify step at the target draft acceptance vs now (geometric acceptance model)
 *   host overhead   the share of wall time the GPU is idle in a decode step (launches, host work)
 *   prefill         the gap of prefill throughput to its target
 * Each is a bound on one metric, not a forecast: what a perfect change in that class could give.
 */

import type { LoomConfig } from "./config.ts";
import type { Ledger, LedgerEntry } from "./ledger.ts";
import { progressMetrics, readState } from "./state.ts";
import { withCeilings } from "./ceilings.ts";

export type LeverClass = "kernel" | "acceptance" | "overhead" | "prefill" | "other";

export interface Opportunity {
  lever: LeverClass;
  /** The family or metric it concerns. */
  target: string;
  metric: string;
  /** Upper bound on the end-to-end gain on `metric`, percent. */
  boundPct: number;
  why: string;
  /** A named sub-lever of another entry (its target): e.g. block verification under dec_acc. */
  parent?: string;
}

/**
 * The ways to raise draft acceptance, named so each is worked and closed on its own (the Inkling run's coupled
 * proposals waited 8.7 h behind kernel tuning while "acceptance" was one undifferentiated line). Each is bounded by
 * the acceptance bound; block verification also by what it was measured to give.
 */
export const ACCEPTANCE_SUBLEVERS: Array<{ name: string; capPct?: number; why: string }> = [
  { name: "block verification", capPct: 8, why: "verify the draft block jointly instead of token by token: lossless at T>0, 5-8% over token-wise verification (Sun et al., ICLR 2025)" },
  { name: "coupled/Gumbel multi-draft", why: "draw the drafts with the sampler's own randomness (coupled or Gumbel-max proposals), so more of them survive at T>0" },
  { name: "dynamic depth/tree", why: "choose the draft depth or tree per step from the prefix's predicted survival, instead of a fixed depth" },
  { name: "drafter temperature", why: "sample the drafter at a temperature matched to the target's, which changes acceptance at T>0 (verification keeps the output exact)" },
];

/** Expected tokens per verify step with draft depth d and per-token acceptance a (geometric: 1 + a + ... + a^d). */
export const tokensPerStep = (a: number, d: number) => (a >= 1 ? d + 1 : (1 - a ** (d + 1)) / (1 - a));

/** A profile measured the prefill benchmark when its trial's focus was prefill; every other profile is decode's. */
export const profileFocus = (r: LedgerEntry): "decode" | "prefill" => (r.focus === "prefill" ? "prefill" : "decode");

export function latestProfiled(ledger: Ledger, champion?: string, focus: "decode" | "prefill" = "decode"): LedgerEntry | undefined {
  const rows = ledger.query({ kind: "variant" }).filter((r) => profileFocus(r) === focus);
  return rows.filter((r) => r.label === champion && r.profileFamilies?.length).at(-1) ?? rows.filter((r) => r.profileFamilies?.length).at(-1);
}

export function opportunityMap(cfg: LoomConfig, ledger: Ledger): Opportunity[] {
  const st = readState(cfg.stateDir);
  const m = progressMetrics(st);
  const t = st.targets ?? {};
  const out: Opportunity[] = [];
  const row = latestProfiled(ledger, st.champion?.label);
  // A kernel family's bound is in the metric of the benchmark its profile ran: a prefill profile's share is of prefill
  // time (the Inkling run's "prefill GEMM ... up to +10% dec_tps" came from a prefill profile read as decode). Measured
  // ceilings are decode bandwidth measurements, so they apply to decode profiles only.
  const pfRow = latestProfiled(ledger, st.champion?.label, "prefill");
  const pfMetric = ["pf8k_tps", "pf2k_tps"].find((k) => m[k] !== undefined) ?? Object.keys(m).find((k) => /^pf\d+k_tps$/.test(k)) ?? "pf8k_tps";
  const families = [
    ...withCeilings(row?.profileFamilies ?? [], ledger).map((f) => ({ f, metric: "dec_tps", target: f.name })),
    ...(pfRow?.profileFamilies ?? []).map((f) => ({ f: f as typeof f & { ceilingMeasured?: boolean }, metric: pfMetric, target: `${f.name} (prefill)` })),
  ];
  for (const { f, metric, target } of families) {
    const gap = f.bwPct !== undefined ? Math.max(0, 1 - f.bwPct / 100) : 0.5;
    // Removing a fraction `share x gap` of the step time speeds the metric up by 1 / (1 - x) - 1.
    const x = (f.sharePct / 100) * gap;
    out.push({ lever: "kernel", target, metric, boundPct: (1 / (1 - Math.min(x, 0.95)) - 1) * 100, why: `${f.sharePct.toFixed(0)}% of ${metric === "dec_tps" ? "decode" : "prefill"} GPU time${f.bwPct !== undefined ? ` at ${f.bwPct.toFixed(0)}% of ${f.ceilingMeasured ? "its measured ceiling" : "bandwidth"}` : ", bandwidth use unknown (half counted)"}` });
  }
  const d = cfg.opportunity.draftDepth;
  for (const [acc, tps] of [["dec_acc", "dec_tps"], ["code_acc", "code_tps"]] as const) {
    const a = m[acc];
    if (a === undefined || !d) continue;
    const goal = t[acc] ?? cfg.opportunity.acceptanceGoal;
    if (goal <= a) continue;
    const gain = (tokensPerStep(goal, d) / tokensPerStep(a, d) - 1) * 100;
    out.push({ lever: "acceptance", target: acc, metric: tps, boundPct: gain, why: `draft acceptance ${a.toFixed(2)} -> ${goal.toFixed(2)} at depth ${d}: ${tokensPerStep(a, d).toFixed(2)} -> ${tokensPerStep(goal, d).toFixed(2)} tokens per verify step (at the same step time)` });
    if (acc === "dec_acc") for (const sl of ACCEPTANCE_SUBLEVERS) out.push({ lever: "acceptance", target: `${acc}: ${sl.name}`, metric: tps, boundPct: Math.min(gain, sl.capPct ?? gain), why: sl.why, parent: acc });
  }
  const ov = row?.profileOverheadPct;
  if (ov !== undefined && ov > 0) out.push({ lever: "overhead", target: "host and launch", metric: "dec_tps", boundPct: (1 / (1 - Math.min(ov, 95) / 100) - 1) * 100, why: `the GPU idles ${ov.toFixed(0)}% of a decode request's wall time` });
  for (const k of Object.keys(t).filter((k) => /^pf\d+k_tps$/.test(k))) {
    if (m[k] !== undefined && t[k] > m[k]) out.push({ lever: "prefill", target: k, metric: k, boundPct: (t[k] / m[k] - 1) * 100, why: `${m[k].toFixed(0)} tok/s against the target ${t[k]}` });
  }
  return out.sort((a, b) => b.boundPct - a.boundPct);
}

/** The bound for a candidate's lever class and target, if the map has one (an expected gain above it is capped). */
export function boundFor(map: Opportunity[], lever: LeverClass | undefined, target?: string): number | undefined {
  if (!lever) return undefined;
  const hits = map.filter((o) => o.lever === lever && (!target || o.target === target || new RegExp(target).test(o.target)));
  return hits.length ? Math.max(...hits.map((o) => o.boundPct)) : undefined;
}

export function formatOpportunities(map: Opportunity[], max = 8): string {
  if (!map.length) return "No opportunity map yet: it needs a champion with a profile (and targets for acceptance and prefill).";
  // Sub-levers are listed under their parent, not in the top-N.
  const line = (o: Opportunity) => `- ${o.lever} ${o.target}: up to +${o.boundPct.toFixed(0)}% ${o.metric} (${o.why})`;
  const subs = (o: Opportunity) => map.filter((x) => x.parent === o.target).map((x) => `  ${line(x)}`);
  return ["Opportunity map (upper bounds on end-to-end gain, largest first):", ...map.filter((o) => !o.parent).slice(0, max).flatMap((o) => [line(o), ...subs(o)])].join("\n");
}
