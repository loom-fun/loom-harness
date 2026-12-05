/**
 * The agent's own ideas, other people's leads, and what to try next (docs/creativity.md).
 *
 * From two literature reviews (vetted by the Inkling supervisor, approved by the user):
 * - fixation comes from examples shown BEFORE ideation (Jansson & Smith 1991; Sio et al. 2015), so leads are pulled,
 *   not pushed, and the agent records its own ideas for a hot spot first (also the attribution baseline: Leahy et
 *   al. 2020 found self-generated first ideas fixate too, so this is not a quality claim);
 * - no published system keeps diversity with a provenance quota; they rank by expected gain (KernelAgent, KernelBand:
 *   profile-driven, saturated resources masked), decay a prior that keeps failing (piBO), and reject near-duplicate
 *   proposals (ShinkaEvolve). Retrieval and expert hints mostly helped kernel agents, so leads stay, ranked.
 * So:
 *   - every candidate (an untried own idea or an open lead) is scored: the hot spot's share of GPU time x its gap to
 *     the roofline x P(success); a lead's weight falls with its failures on our IR and rises with its wins; an untried
 *     own idea gets a small exploration bonus; a hot spot near its roofline, or closed, is masked;
 *   - diversity: at most `maxLeadStreak` lead trials in a row, then an own idea; a trial whose diff is nearly the same
 *     as a recent unkept one (same env) is refused;
 *   - stuck, concretely: a hot spot's leads open without own ideas after `stuckAfter` consecutive non-improving
 *     trials on it with the compile-report bottleneck unchanged; it closes after `closeAfter`; a new champion
 *     reopens it;
 *   - a pre-registered review: after `reviewAfter` trials, if leads win at least as often per trial as own ideas, a
 *     policy-review event lets the user relax the remaining gate.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { matchPriorAttempts, readClosedDoors } from "./closeddoors.ts";
import { type Lead, leadStates } from "./leads.ts";
import { fmtGainPct, fmtRegressedPct, openReworkItems } from "./rework.ts";
import { type Ledger, type LedgerEntry, UNMEASURED, rowIdeas } from "./ledger.ts";
import { withCeilings } from "./ceilings.ts";
import { opportunityMap } from "./opportunity.ts";
import { calibration, forecastScore, forecastTrust, latestForecasts, leverBonus } from "./ranker.ts";

export { rowIdeas };

// An unmeasured trial says nothing about its change: not a trial for novelty, streaks or win rates.
const isTrial = (r: LedgerEntry) => r.kind === "variant" && !!r.verdict && !r.verdict.startsWith("baseline") && !r.verdict.startsWith("failed") && !r.verdict.startsWith(UNMEASURED) && !r.verdict.startsWith("rejected: no-op");
// Rejected before any measurement (a static or compile check on its kernels, an integrity stop): no evidence that the
// idea is slow, so a change like it is not a near-duplicate (AUDIT P5: t37, t39, t47, t72 were refused as twins of such).
const neverMeasured = (r: LedgerEntry) => /^rejected: (kernels:|integrity)/.test(r.verdict ?? "");
export const isKept = (r: LedgerEntry) => r.verdict === "better" || !!r.verdict?.startsWith("fix") || !!r.verdict?.startsWith("baseline");
const trials = (ledger: Ledger) => ledger.query({ kind: "variant" }).filter(isTrial);

const safeRe = (p: string) => {
  try {
    return new RegExp(p);
  } catch {
    return new RegExp(p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  }
};

/* ------------------------------------------------------------------------------------------ */
/* the record by source                                                                         */

export interface SourceStats {
  own: number;
  lead: number;
  ownKept: number;
  leadKept: number;
  recentOwn: number;
  recentLead: number;
  ideas: number;
}

export function sourceStats(ledger: Ledger, window: number): SourceStats {
  const all = trials(ledger);
  const recent = all.slice(-window);
  return {
    own: all.filter((r) => !r.lead).length,
    lead: all.filter((r) => r.lead).length,
    ownKept: all.filter((r) => !r.lead && isKept(r)).length,
    leadKept: all.filter((r) => r.lead && isKept(r)).length,
    recentOwn: recent.filter((r) => !r.lead).length,
    recentLead: recent.filter((r) => r.lead).length,
    ideas: ledger.notes(["idea"]).length,
  };
}

const rate = (k: number, n: number) => (n ? `${((k / n) * 100).toFixed(0)}% kept` : "none yet");
export const formatSources = (s: SourceStats) =>
  `ideas: ${s.own} trials of your own (${s.ownKept} kept, ${rate(s.ownKept, s.own)}), ${s.lead} from leads (${s.leadKept} kept, ${rate(s.leadKept, s.lead)}); last ${s.recentOwn + s.recentLead}: ${s.recentOwn} own; ${s.ideas} ideas recorded`;

/** After `after` trials, whether leads win at least as often per trial as own ideas (then the gate may be relaxed). */
export function policyReview(ledger: Ledger, after: number): string | undefined {
  const s = sourceStats(ledger, after);
  if (s.own + s.lead < after || !s.lead) return undefined;
  const own = s.own ? s.ownKept / s.own : 0;
  const lead = s.leadKept / s.lead;
  return lead >= own ? `after ${s.own + s.lead} trials leads win ${(lead * 100).toFixed(0)}% of their trials and your own ideas ${(own * 100).toFixed(0)}%: the own-ideas-first gate may be relaxed (leads.ownIdeasFirst)` : undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* hot spots                                                                                    */

/** The kernels and families of the champion's latest profile (share of GPU time, bandwidth use where known). */
export function hotSpots(ledger: Ledger, champion?: string): NonNullable<LedgerEntry["profileFamilies"]> {
  const rows = ledger.query({ kind: "variant" });
  const row = rows.filter((r) => r.label === champion && (r.profileFamilies?.length || r.profileTop?.length)).at(-1) ?? rows.filter((r) => r.profileFamilies?.length || r.profileTop?.length).at(-1);
  // Measured ceilings (loom_note kind ceiling) replace the profile's estimate.
  if (row?.profileFamilies?.length) return withCeilings(row.profileFamilies, ledger);
  return withCeilings((row?.profileTop ?? []).map((k) => ({ name: k.name, sharePct: k.sharePct, kernels: [k.name] })), ledger);
}

/** Share of GPU time and the highest bandwidth use among the families a hot-spot pattern touches. */
function spotOf(families: NonNullable<LedgerEntry["profileFamilies"]>, pattern: string | undefined) {
  if (!pattern) return { sharePct: 0, bwPct: undefined as number | undefined, found: false };
  const re = safeRe(pattern);
  const hit = families.filter((f) => re.test(f.name) || f.kernels.some((k) => re.test(k)));
  const bw = hit.map((f) => f.bwPct).filter((x): x is number => x !== undefined);
  return { sharePct: hit.reduce((a, f) => a + f.sharePct, 0), bwPct: bw.length ? Math.max(...bw) : undefined, found: hit.length > 0, measured: hit.some((f) => (f as { ceilingMeasured?: boolean }).ceilingMeasured) };
}

/** Whether a trial worked on a hot spot: its declared kernels, its lead's hot spot, or its idea's target. */
function onSpot(r: LedgerEntry, re: RegExp, leadSpot: (id: string) => string | undefined, ideaTarget: (id: string) => string | undefined): boolean {
  if (r.kernels?.some((k) => re.test(k))) return true;
  const ls = r.lead ? leadSpot(r.lead) : undefined;
  if (ls && (re.test(ls) || safeRe(ls).source === re.source)) return true;
  return rowIdeas(r).some((id) => {
    const it = ideaTarget(id);
    return !!it && re.test(it);
  });
}

export interface SpotState {
  /** Consecutive non-improving trials on it since the last keep anywhere (a new champion changes the profile). */
  misses: number;
  /** The compile-report bottleneck stayed the same across those trials (or was not measured). */
  sameBottleneck: boolean;
}

export function spotState(stateDir: string, ledger: Ledger, hotspot: string): SpotState {
  const re = safeRe(hotspot);
  const leads = leadStates(stateDir);
  const ideas = new Map(ledger.notes(["idea"]).map((n) => [n.id, n.target ?? n.text ?? ""]));
  const all = trials(ledger);
  const lastKeep = all.map(isKept).lastIndexOf(true);
  const since = all.slice(lastKeep + 1).filter((r) => onSpot(r, re, (id) => leads.get(id)?.lead.hotspot, (id) => ideas.get(id)));
  const limiters = since.map((r) => Object.entries(r.limiters ?? {}).filter(([k]) => re.test(k)).map(([, v]) => v).join(",")).filter(Boolean);
  return { misses: since.length, sameBottleneck: new Set(limiters).size <= 1 };
}

/* ------------------------------------------------------------------------------------------ */
/* gates                                                                                         */

/** The agent's recorded ideas for a hot spot (its target or text names a kernel the pattern matches). */
export function ideasFor(ledger: Ledger, hotspot: string | undefined): LedgerEntry[] {
  const ideas = ledger.notes(["idea"]);
  if (!hotspot) return ideas;
  const re = safeRe(hotspot);
  return ideas.filter((n) => re.test(n.target ?? "") || re.test(n.text ?? ""));
}

/** The low end of an expected end-to-end gain, percent (a range counts by its low end: claims run optimistic). */
export const gainPct = (g?: Lead["expectedGain"]) => (g === undefined ? undefined : Array.isArray(g.pct) ? Math.min(...g.pct) : g.pct);

/** A lead too valuable to hold behind the own-ideas gate: priority 1, or an expected gain at least leads.bypassGainPct. */
export const highValue = (cfg: LoomConfig, lead?: Pick<Lead, "priority" | "expectedGain">) => !!lead && (lead.priority === 1 || (gainPct(lead.expectedGain) ?? 0) >= cfg.leads.bypassGainPct);

/** Why a new lead cannot open now (own ideas first, unless stuck on its hot spot or too valuable to wait), or undefined. */
export function leadLocked(stateDir: string, ledger: Ledger, cfg: LoomConfig, lead?: Pick<Lead, "hotspot" | "priority" | "expectedGain">): string | undefined {
  const need = cfg.leads.ownIdeasFirst;
  if (!need) return undefined;
  if (highValue(cfg, lead)) return undefined;
  if (lead?.hotspot) {
    const st = spotState(stateDir, ledger, lead.hotspot);
    if (st.misses >= cfg.leads.stuckAfter && st.sameBottleneck) return undefined;
  }
  const have = ideasFor(ledger, lead?.hotspot).length;
  if (have >= need) return undefined;
  const target = lead?.hotspot ? ` for ${lead.hotspot}` : "";
  return `first record ${need - have} more idea${need - have > 1 ? "s" : ""} of your own${target} (loom_note kind idea, target the kernel): think from the profile before reading what others did`;
}

/** At most `maxLeadStreak` lead trials in a row: then the next trial must be an own idea. */
export function leadStreakBreached(ledger: Ledger, cfg: LoomConfig): string | undefined {
  const max = cfg.leads.maxLeadStreak;
  if (!max) return undefined;
  const recent = trials(ledger).slice(-max);
  return recent.length === max && recent.every((r) => r.lead) ? `your last ${max} trials were leads: try an idea of your own next (loom_note kind idea, then loom_try with idea: <its id>)` : undefined;
}

/* ------------------------------------------------------------------------------------------ */
/* novelty                                                                                       */

/** A change's fingerprint: hashes of its normalized added lines (ignoring blank and very short ones). */
export function diffSignature(added: string[]): string[] {
  const set = new Set<string>();
  for (const l of added) {
    const t = l.replace(/\s+/g, " ").trim();
    if (t.length >= 8) set.add(createHash("sha1").update(t).digest("hex").slice(0, 10));
  }
  return [...set].sort().slice(0, 400);
}

export function similarity(a: string[], b: string[]): number {
  if (!a.length || !b.length) return 0;
  const sb = new Set(b);
  const inter = a.filter((x) => sb.has(x)).length;
  return inter / (a.length + b.length - inter);
}

/** A recent unkept trial with the same env whose change is nearly the same as this one, if any. */
export function nearDuplicate(ledger: Ledger, sig: string[], env: Record<string, string>, threshold: number, recent = 12): LedgerEntry | undefined {
  if (!threshold || sig.length < 3) return undefined;
  const same = (e?: Record<string, string>) => JSON.stringify(Object.entries(e ?? {}).sort()) === JSON.stringify(Object.entries(env).sort());
  return trials(ledger)
    .slice(-recent)
    .reverse()
    // An undecided one (inconclusive, or parked on the stack) is not a twin: measuring it again pools its pairs.
    .find((r) => !isKept(r) && !neverMeasured(r) && !/^(inconclusive|stack:)/.test(r.verdict ?? "") && r.diffSig?.length && same(r.env) && similarity(sig, r.diffSig) >= threshold);
}

/* ------------------------------------------------------------------------------------------ */
/* ranking by expected gain                                                                     */

export interface Candidate {
  kind: "idea" | "lead" | "rework";
  id: string;
  title: string;
  hotspot?: string;
  score: number;
  why: string;
  masked?: string;
  locked?: string;
  /** Prior closed-door trial ids matching this idea or lead (lib/closeddoors.ts). */
  priorTrials?: string[];
}

/**
 * Untried own ideas and open leads, best expected gain first: share of GPU time of the hot spot x its gap to the
 * roofline x P(success). P(success) starts at 0.3; a lead's is scaled by its fit and measured evidence, divided by
 * (1 + its failures here) and multiplied by (1 + its wins); an untried own idea gets +0.1 for exploration. A hot spot
 * at saturatedPct of its roofline, or closed after closeAfter misses, is masked (shown last, with the reason).
 */
export function rankCandidates(stateDir: string, ledger: Ledger, cfg: LoomConfig, champion?: string): Candidate[] {
  const fams = hotSpots(ledger, champion);
  const rows = trials(ledger);
  const out: Candidate[] = [];
  const doors = cfg.closedDoors.enabled ? readClosedDoors(cfg) : [];
  const wsName = path.basename(cfg.workspace);
  const priorsFor = (text: string, hotspot?: string): string[] | undefined => {
    if (!doors.length) return undefined;
    const hits = matchPriorAttempts(doors, { text, kernels: hotspot ? [hotspot] : [] }, { max: 3, workspace: wsName });
    return hits.length ? hits.map((h) => `${h.door.workspace} ${h.door.trial}`) : undefined;
  };
  // A ranker forecast, where there is one, decides (capped at the opportunity bound, with a bonus for lever classes
  // tried little); otherwise the hot-spot heuristic below.
  const forecasts = latestForecasts(stateDir);
  const map = opportunityMap(cfg, ledger);
  // Forecasts count by how well they have ranked so far; the less they are trusted, the more the exploration bonus.
  const trust = forecastTrust(calibration(ledger, stateDir));
  const bonus = leverBonus(ledger, stateDir, cfg.ranker.explore * (2 - trust));
  const blend = (fcScore: number, prior: number, why: string) => ({ score: trust * fcScore + (1 - trust) * prior, why: trust < 0.7 ? `${why} [forecast weight ${(trust * 100).toFixed(0)}%]` : why });
  const score = (hotspot: string | undefined, p: number, gain?: Lead["expectedGain"]) => {
    // An explicit end-to-end estimate is in the same units as share x gap (the fraction of the metric to gain).
    const g = gainPct(gain);
    if (g !== undefined) return { score: (g / 100) * p, why: `expected ${g}% on ${gain!.metric} end to end, P ${p.toFixed(2)}` };
    const spot = spotOf(fams, hotspot);
    const share = hotspot ? (spot.found ? spot.sharePct / 100 : 0.02) : 0.1;
    const gap = spot.bwPct === undefined ? 0.5 : Math.max(0, 1 - spot.bwPct / 100);
    let masked: string | undefined;
    if (spot.measured && spot.bwPct !== undefined && spot.bwPct >= cfg.leads.closedAtCeilingPct) masked = `${hotspot} is closed: measured at ${spot.bwPct.toFixed(1)}% of its hardware ceiling`;
    else if (!spot.measured && spot.bwPct !== undefined && spot.bwPct >= cfg.leads.saturatedPct) masked = `${hotspot} is at ${spot.bwPct.toFixed(0)}% of its bandwidth roofline`;
    else if (hotspot && spotState(stateDir, ledger, hotspot).misses >= cfg.leads.closeAfter) masked = `${hotspot} closed after ${cfg.leads.closeAfter} non-improving trials (a new champion reopens it)`;
    const why = `${hotspot ? `${(share * 100).toFixed(0)}% of GPU time` : "no hot spot"}, gap ${(gap * 100).toFixed(0)}%, P ${p.toFixed(2)}`;
    return { score: masked ? 0 : share * gap * p, why, masked };
  };
  for (const n of ledger.notes(["idea"])) {
    if (rows.some((r) => rowIdeas(r).includes(n.id))) continue;
    const hotspot = n.target;
    const fc = forecastScore(forecasts.get(n.id), map, bonus);
    const prior = score(hotspot, 0.3 + 0.1, n.expectedGain);
    const priorTrials = priorsFor(n.text ?? "", hotspot);
    out.push({ kind: "idea", id: n.id, title: (n.text ?? "").slice(0, 100), hotspot, ...prior, ...(fc && !prior.masked ? blend(fc.score, prior.score, fc.why) : {}), ...(priorTrials ? { priorTrials } : {}) });
  }
  for (const s of leadStates(stateDir).values()) {
    if (!["new", "delivered", "parked"].includes(s.status)) continue;
    // Its trials: those that named it, and those linked to it afterwards (loom-pi leads link).
    const mine = rows.filter((r) => r.lead === s.lead.id || (r.label !== undefined && s.trials.includes(r.label)));
    const wins = mine.filter(isKept).length;
    const fails = mine.length - wins;
    const fit = s.lead.fit === "adapt" ? 0.7 : s.lead.fit === "unknown" ? 0.85 : 1;
    const evidence = s.lead.evidence && /\d/.test(s.lead.evidence) && !/^none/i.test(s.lead.evidence) ? 1.2 : 1;
    const parked = s.status === "parked" ? 0.5 : 1;
    const p = Math.min(0.95, (0.3 * fit * evidence * parked * (1 + wins)) / (1 + fails));
    const locked = s.status === "new" ? leadLocked(stateDir, ledger, cfg, s.lead) : undefined;
    const pr = s.lead.priority === 1 ? 1.5 : s.lead.priority === 3 ? 0.8 : 1;
    const base = score(s.lead.hotspot, Math.min(0.95, p * pr), s.lead.expectedGain);
    const fc = forecastScore(forecasts.get(s.lead.id), map, bonus);
    const priorTrials = locked ? undefined : priorsFor(`${s.lead.title} ${s.lead.idea ?? ""} ${s.lead.mechanism ?? ""}`, s.lead.hotspot);
    // A forecast refines the score; a lead's own failures here still discount it (piBO: a prior that keeps failing fades).
    out.push({ kind: "lead", id: s.lead.id, title: s.lead.title, hotspot: s.lead.hotspot, locked, ...base, ...(fc && !base.masked ? blend((fc.score * (1 + wins)) / (1 + fails), base.score, fc.why) : {}), ...(priorTrials ? { priorTrials } : {}) });
  }
  // Rework items (proven win on one metric + regression on another, K=3 rebuild budget): surface by measured expected value.
  for (const rw of openReworkItems(stateDir)) {
    const failed = rw.attempts.filter((a) => a.outcome !== "kept").length;
    const pRework = Math.min(0.85, 0.65 / (1 + failed * 0.5));
    const g = typeof rw.gainPct === "number" && Number.isFinite(rw.gainPct) ? rw.gainPct : 0;
    const ev = (g / 100) * pRework;
    const gainTxt = fmtGainPct(rw.gainPct);
    const regTxt = fmtRegressedPct(rw.regressedPct);
    out.push({
      kind: "rework",
      id: rw.id,
      title: `${rw.title} (${gainTxt} ${rw.gainMetric}, regressed ${regTxt} ${rw.regressedMetric}; attempt ${rw.attempts.length}/${rw.maxAttempts})`,
      hotspot: rw.hotspot,
      score: ev,
      why: `rework proven ${gainTxt} on ${rw.gainMetric} (fix ${regTxt} ${rw.regressedMetric}), P ${pRework.toFixed(2)}`,
    });
  }
  return out.sort((a, b) => Number(!!a.masked) - Number(!!b.masked) || b.score - a.score);
}

export function formatCandidates(cs: Candidate[], max = 8): string {
  if (!cs.length) return "No untried ideas or open leads: record ideas with loom_note kind idea.";
  // A locked lead shows neither id nor title: seeing the idea is what the lock prevents.
  const line = (c: Candidate) =>
    c.locked
      ? `- lead (locked)${c.hotspot ? ` [${c.hotspot}]` : ""} (score ${c.score.toFixed(3)}: ${c.why}): opens once you ${c.locked.replace(/^first /, "")}`
      : `- ${c.kind === "idea" ? "your idea" : c.kind === "rework" ? "rework" : "lead"} ${c.id}: ${c.title}${c.hotspot ? ` [${c.hotspot}]` : ""} (score ${c.score.toFixed(3)}: ${c.why})${c.priorTrials?.length ? ` [prior closed doors: ${c.priorTrials.join(", ")}]` : ""}${c.masked ? ` MASKED: ${c.masked}` : ""}`;
  return ["Next by expected gain per trial (the ranker's forecast capped by its lever's bound, else hot-spot share x roofline gap, x P(success)):", ...cs.slice(0, max).map(line), ...(cs.length > max ? [`... ${cs.length - max} more`] : [])].join("\n");
}

/**
 * E4: Plateau + principle-collapse detector.
 *
 * Credits:
 * - Principle-Level Local Optima (§3, https://arxiv.org/abs/2610.24291): effective principle diversity N_eff = exp(-sum p ln p)
 *   and Headroom ^ Plateau ^ Narrow collapse predicate.
 * - AdaEvolve (§3.4, https://arxiv.org/abs/2602.20133): exponential moving average of improvement G_t to trigger exploration.
 */
export interface TrialPrincipleSample {
  principle?: string;
  mechanism?: string;
  engaged?: boolean;
  kept?: boolean;
  gainPct?: number;
}

export interface PrincipleCollapseReport {
  collapsed: boolean;
  neff: number;
  emaGt: number;
  headroomOk: boolean;
  plateau: boolean;
  narrow: boolean;
  recentPrinciples: string[];
  untriedPrinciples: string[];
  reservedBranchBudget: number;
  prompt?: string;
}

/** Effective number of distinct principles/mechanisms N_eff = exp(-sum p_i ln p_i) over engaged recent trials. */
export function principleEntropyNeff(samples: TrialPrincipleSample[], window = 8): { neff: number; counts: Record<string, number> } {
  const recent = samples.filter((s) => s.engaged !== false).slice(-window);
  const counts: Record<string, number> = {};
  for (const s of recent) {
    const key = (s.principle ?? s.mechanism ?? "unspecified").trim().toLowerCase() || "unspecified";
    counts[key] = (counts[key] ?? 0) + 1;
  }
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  if (total === 0) return { neff: 0, counts };
  let h = 0;
  for (const c of Object.values(counts)) {
    const p = c / total;
    if (p > 0) h -= p * Math.log(p);
  }
  return { neff: Number(Math.exp(h).toFixed(3)), counts };
}

/** AdaEvolve §3.4 improvement EMA G_t over positive kept gains (0 for non-kept trials). */
export function improvementEma(samples: TrialPrincipleSample[], alpha = 0.3): number {
  let g = 0;
  for (const s of samples) {
    const x = s.kept && (s.gainPct ?? 0) > 0 ? s.gainPct! : 0;
    g = alpha * x + (1 - alpha) * g;
  }
  return Number(g.toFixed(4));
}

/**
 * Evaluate Headroom ^ Plateau ^ Narrow over recent trials.
 * When collapsed, reserves a branch budget (`reservedBranchBudget = 1`) for an untried mechanism chosen by the agent.
 */
export function detectPrincipleCollapse(opts: {
  samples: TrialPrincipleSample[];
  allPrinciples: string[];
  headroomPct: number;
  window?: number;
  minHeadroomPct?: number;
  plateauThresholdPct?: number;
  maxNeff?: number;
  alpha?: number;
}): PrincipleCollapseReport {
  const window = opts.window ?? 8;
  const minHeadroom = opts.minHeadroomPct ?? 2.0;
  const plateauThr = opts.plateauThresholdPct ?? 0.25;
  const maxNeff = opts.maxNeff ?? 1.8;

  const { neff, counts } = principleEntropyNeff(opts.samples, window);
  const emaGt = improvementEma(opts.samples.slice(-window), opts.alpha ?? 0.3);
  const recentPrinciples = Object.keys(counts);
  const recentSet = new Set(recentPrinciples);
  const untriedPrinciples = opts.allPrinciples.filter((p) => !recentSet.has(p.trim().toLowerCase()));

  const headroomOk = opts.headroomPct >= minHeadroom;
  const plateau = opts.samples.length >= Math.min(4, window) && emaGt <= plateauThr;
  const narrow = recentPrinciples.length > 0 && neff <= maxNeff;
  const collapsed = headroomOk && plateau && narrow;

  return {
    collapsed,
    neff,
    emaGt,
    headroomOk,
    plateau,
    narrow,
    recentPrinciples,
    untriedPrinciples,
    reservedBranchBudget: collapsed ? 1 : 0,
    ...(collapsed
      ? {
          prompt: `Principle collapse detected (N_eff=${neff} <= ${maxNeff}, G_t=${emaGt}% <= ${plateauThr}%, headroom=${opts.headroomPct}%): reserve 1 branch for a mechanism not tried in the last ${window} trials (recent: ${recentPrinciples.join(", ")}; untried candidates: ${untriedPrinciples.join(", ") || "agent choice"}).`,
        }
      : {}),
  };
}

/** High-value leads (priority 1, or a large expected gain) still untried after leads.highValueStaleTrials trials. */
export function staleHighValue(stateDir: string, ledger: Ledger, cfg: LoomConfig): Array<{ lead: Lead; waited: number }> {
  const rows = trials(ledger);
  return [...leadStates(stateDir).values()]
    .filter((s) => (s.status === "new" || s.status === "delivered") && highValue(cfg, s.lead))
    .map((s) => ({ lead: s.lead, waited: rows.filter((r) => s.added && r.ts > s.added).length }))
    .filter((x) => x.waited >= cfg.leads.highValueStaleTrials);
}
