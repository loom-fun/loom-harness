/**
 * `loom_try`: one call from "I changed the working tree" to a verdict.
 *
 * The model supplies a lever name and optionally env knobs. The harness does the
 * rest: hash the source and env (a repeat returns the earlier verdict), refuse if
 * the GPU is not ours, build, check kernel resources, run unit tests, measure the
 * trial against the champion with interleaved runs, run the dev gate, decide, and
 * keep or reject. Stages run cheapest first and stop at the first failure.
 *
 * Everything that touches a real binary goes through a `Runner` and a command
 * template from config, so the logic here is tested with fakes.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { unreleasedFinishedPkgs } from "./autorelease.ts";
import { type GuardRegime, HARNESS_ROOT, type LoomConfig, fillTemplate } from "./config.ts";
import { type Runner, lastJson, tailText } from "./exec.ts";
import { Git } from "./git.ts";
import { type Probe, RUN_MARKER, ourNewGpuProcs, listProcs, preflight, waitCool } from "./gpu.ts";
import { type Acquired, readCommittedBytes } from "./memshare.ts";
import { checkBudgets, diffResources, parseCompileReport } from "./kernels.ts";
import { lintConcurrentPackage } from "./conclint.ts";
import { runDeterminismSuite } from "./determinism.ts";
import { precheckCandidate, runServeCheck, validateKernelSymbols, type PrecheckResult } from "./precheck.ts";
import { readFaultLatch, stageTimeoutMs } from "./gpuhang.ts";
import { protectedPackageNames } from "./pkgpin.ts";
import { classifyReworkOutcome, fmtGainPct, fmtRegressedPct, openRework, type MetricOutcome } from "./rework.ts";
import { bisectProvisionalBatch, promotionBatchDue, selectTrialGuards, shouldDeferGate, type ProvisionalKeep } from "./promotion.ts";
import { type Ledger, type LedgerEntry, UNMEASURED, comparable } from "./ledger.ts";
import { type Decided, type PerfResult, type Round, confirmCheck, decide, fmtPct, focusMeasureCfg, largestGainPct, meanMetrics, outlierRounds, progressTracker, runRounds } from "./measure.ts";
import { higherIsBetter, type PairedComparison } from "./stats.ts";
import { runAudit } from "./audit.ts";
import { effectiveGuardForTrial, formatGuards, guardCosts, runGuards } from "./guards.ts";
import { deviceKey, floorsFrom, readCalibration } from "./calibrate.ts";
import { sdkVersion } from "./conditions.ts";
import { commandEnv, shell, stopPid, localEnv } from "./platform.ts";
import { changedKernels, drafterProgramChanged, guardScenario, verifyDispatchedKernelsIdentical } from "./kernelscope.ts";
import { analyzeProfile, diagnose, formatAnalysis, formatTimeline, kernelShifts, loadFamilies, parseTimeline, profileRuns, readRoofline, sideEffects } from "./profile.ts";
import { timelineFlags } from "./loomprofile.ts";
import { applyOutcome, readTechniques, writeBlock, writeTechniques } from "./techniques.ts";
import { type Lead, deliverLeads, leadStates, recordLead } from "./leads.ts";
import { diffSignature, formatCandidates, leadLocked, leadStreakBreached, nearDuplicate, policyReview, rankCandidates, staleHighValue } from "./creativity.ts";
import { findPriorAttempts, formatPriorAttempts, recordTrialClosedDoor } from "./closeddoors.ts";
import { diversifyNote } from "./diversify.ts";
import { claimedGains, reproductionNote, transferSource } from "./transfer.ts";
import { globToRegExp, verifyProtected } from "./protect.ts";
import { overlap } from "./scout.ts";
import { dirtyChoices, makeClean } from "./cleanchoices.ts";
import { emitEvent } from "./events.ts";
import { holdsWork, pausedText } from "./pause.ts";
import { type WarmPair, openWarmPair, warmEnabledForPerf } from "./warm.ts";
import { proxyFloor, proxyKernels, proxyMetrics } from "./kernelproxy.ts";
import { syncLeverGoals, underMdeRefusal } from "./levergoals.ts";
import { creditHint, creditsTrailer, mergeCredits, writeCreditsFile } from "./attribution.ts";
import { clearWin, lookConfidence } from "./fasttrack.ts";
import { workspaceTag, writeMeasuringMarker } from "./lockroot.ts";
import { awaitGate, postGate, runGuardsSpread } from "./spread.ts";
import { cancelTrial, clearTrial } from "./stages.ts";
import { formatStack, maybeQueueStack, park, parkUnderMde, recordStackResult, stackRelation, unpark } from "./stack.ts";
import { type Prediction, type ProfileSide, judgeMechanism } from "./mechanism.ts";
import { stripBoxNoise, cpuLock, waitCpuQuiet } from "./box.ts";
import { recordChampionPass } from "./championcheck.ts";
import { lintPackage, newFindings } from "./lint.ts";
import { currentStreak, streakBlock, streakNote } from "./streak.ts";
import { type HarnessState, clearTrialActivity, readState, setMeasuring, updateState } from "./state.ts";
import { type EnvDiff, applyEnvDiff, championEnv, mergeEnv } from "./envmerge.ts";
import { requeueSuperseded } from "./supersede.ts";
import { requeueAfterBoxDrop, sshDropped } from "./boxretry.ts";
import { needsUserMatch } from "./needsuser.ts";
import { buildEnvSdkMismatch, sdkMismatch } from "./sdkcheck.ts";
import type { Trace } from "./trace.ts";

/** A submitted trial: its id, and the exact source (a commit) and env it will be measured with. */
export interface Frozen {
  trial: string;
  hash: string;
  commit: string;
  env: Record<string, string>;
  submittedAt: string;
  /** The champion when it was frozen: what this candidate was built on. */
  base?: { label: string; commit?: string };
  /** HEAD when it was frozen (the snapshot's parent): a keep applies only what the trial changed relative to it. */
  head?: string;
  /** The trial's own knob change against the champion's env (env = that env plus this); re-applied on a rebase. */
  envDiff?: EnvDiff;
  /** Trials in flight when it was frozen (async): a candidate frozen meanwhile may carry their changes. */
  flying?: Array<{ trial: string; commit: string; base?: string; head?: string }>;
  /** The trial this one re-measures (a superseded requeue): its change is this trial's own, never dropped as not kept. */
  of?: string;
}

/** The kind of idea a lever tries: what "principle-level" plateau detection counts. */
export const PRINCIPLES = ["fusion", "layout", "precision", "pipelining", "tiling", "algorithm", "scheduling", "speculation", "memory", "parameter"] as const;
export type Principle = (typeof PRINCIPLES)[number];

/** Effective knobs: the build template's ${NAME:-default} values, overridden by the trial's env. */
export function effectiveKnobs(buildTemplate: string | undefined, env: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of (buildTemplate ?? "").matchAll(/\$\{([A-Z][A-Z0-9_]*):-([^}]*)\}/g)) out[m[1]] = m[2];
  return { ...out, ...env };
}

export interface TryInput {
  /** The artifact backing a quality claim in the hypothesis or mechanism, hashed (lib/evidence.ts). */
  artifact?: { path: string; sha256: string; bytes: number };
  lever: string;
  /** One plain sentence for release notes: what the change does, for readers who are not GPU experts. */
  summary?: string;
  /** Optional minimum token/context position where this change activates (e.g. 65536 for pos>=65536 gated kernels). Exact trials skip shorter guards (maxContextPos < minContextPos) rather than re-timing them. */
  minContextPos?: number;
  /** Whose work the idea came from (lib/attribution.ts): recorded, put in the champion commit and CREDITS.md. */
  credits?: Array<{ url: string; author?: string; ref?: string; license?: string; date?: string }>;
  hypothesis?: string;
  principle?: Principle;
  mechanism?: string;
  /** Set by withChampionEnv: the trial's own knob change against the champion's env (env is already merged). */
  envDiff?: EnvDiff;
  env?: Record<string, string>;
  /**
   * Kernel names to resource-check (root kernels in the compile report); also the kernels this change means to
   * affect: others that move in the profile are flagged as side effects.
   */
  kernels?: string[];
  /** Id of the lead (lib/leads.ts) this trial tries; its credits follow the result. */
  lead?: string;
  /** What the lever targets (a key of commands.perfFocus, e.g. decode or prefill): which benchmark the paired rounds run. */
  focus?: string;
  /** The machine to measure on ("local" or a box name); validated at submission (lib/runnerfair.ts placementError). */
  box?: string;
  /**
   * Set by the harness only (a supervisor-approved re-run after a rule change or an infrastructure fix; not a loom_try
   * parameter): why the same change is measured again. It is not refused as a near-duplicate of its earlier run.
   */
  rerun?: string;
  /** How many times this change was superseded and re-queued (lib/supersede.ts). */
  supersededRuns?: number;
  /** How many times a box dropped this change's ssh connection and it was re-queued (lib/boxretry.ts). */
  boxRetries?: number;
  /** trial.spread: "auto" (default), "off" (every stage on its own machine), or the most machines this trial may use. */
  spread?: "auto" | "off" | number;
  /** Force hard pinning to `box` even under softBoxPreference / fleet runner (default false). */
  pinBox?: boolean;
  /** Marked true for harness auto-fed trials (lib/autofeed.ts): preempted by agent trials in the queue. */
  auto?: boolean;
  /** The agent's own idea (a loom_note kind idea id) this trial tries, or several stacked in one trial. */
  idea?: string | string[];
  /**
   * A correctness fix, not a speed change: kept if the champion fails the gate or serving scenarios (checked again in
   * this trial), this candidate passes them, and it is not slower than the champion beyond the noise floor.
   */
  fix?: boolean;
  /**
   * Only with fix: why this correctness fix may be kept even if slower than the champion. The champion check, gate and
   * perf measurement all still run; a fix slower beyond the margin is never kept automatically but waits for the
   * user's loom-pi approve / decline (lib/approval.ts).
   */
  perfExemptReason?: string;
  /** What should move, and which way (lib/mechanism.ts): the verdict opens with whether it did. */
  predict?: Prediction[];
  /** Kernels that must be dispatched in the candidate's profile, or the change did not engage. */
  dispatched?: string[];
  /** Profile this trial even if it is not kept (otherwise only keeps, and trials whose mechanism check needs it). */
  profile?: boolean;
  /** The change keeps the output bit-identical: if it is too small to measure alone, it is parked on the stack. */
  exact?: boolean;
  /** Set by the harness for a stack trial: the parked entries it measures together (lib/stack.ts). */
  stack?: string[];
  /** A loom_submit candidate (docs/submit.md): the recipe it runs. Such items are scripts/submit-run.mjs's, never trial-run's. */
  recipe?: string;
  /** loom_submit: the lever's family, for doors and rules. */
  family?: string;
  /** loom_submit: free notes kept with the result. */
  notes?: string;
  /** loom_submit: the most bench pairs to run (the recipe's looks up to it, then it). */
  pairs?: number;
  /** loom_submit: the metrics this lever targets, judged instead of the recipe's primary ones (a subset of bench.metrics). */
  primary?: string[];
  /** loom_shootout (lib/shootout.ts): the variants measured against the champion; no commit = the frozen one. */
  shootout?: Array<{ name: string; commit?: string; env?: Record<string, string> }>;
}

export interface StageRecord {
  name: string;
  ok: boolean;
  seconds: number;
  detail?: string;
}

/** stacked: an exact change too small to measure alone, parked on the stack (lib/stack.ts) until it is part of a stack
 * trial. unmeasured: the harness could not measure it (a guard that could not run, the champion's own run failing, the
 * runner dying). Never a rejection: no lever outcome, no lead tried, no streak, and it can be submitted again as is. */
export type Status = "kept" | "rejected" | "rework" | "inconclusive" | "baseline" | "repeat" | "refused" | "failed" | "unmeasured" | "stacked" | "awaiting";

export { UNMEASURED };

export interface TryReport {
  status: Status;
  trial: string;
  summary: string;
  stages: StageRecord[];
  comparisons?: Record<string, PairedComparison>;
  cause?: string;
  refusals?: string[];
  cachedFrom?: string;
  notes?: string[];
}

export interface TrialDeps {
  cfg: LoomConfig;
  run: Runner;
  ledger: Ledger;
  git: Git;
  probe: Probe;
  trace?: Trace;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Primary metrics deciding better/worse. Defaults to every metric present in both arms. */
  primary?: string[];
  rounds?: number;
  conditions?: () => Record<string, unknown>;
  /** GPU pids this harness started, and job root pids; anything else on the GPU is someone else's. */
  owned?: () => { pids: ReadonlySet<number>; roots: ReadonlySet<number> };
  /** Shares GPU memory with a local agent model; absent when the agent is remote. */
  gpu?: { acquire(needBytes: number | undefined): Promise<Acquired> };
  /** Set when this runner measures on a box (lib/box.ts): its name. */
  box?: string;
  /** Starts the strict numeric gate on a held trial (quality.needsUser until "numericGate"); default: job numgate-<trial>. */
  startNumericGate?: (cfg: LoomConfig, trial: string) => Promise<void>;
  /** Called once CPU stages (rebase/build/no-op/lint/kernels/serve-check) pass, right before GPU work begins; returns a release fn. */
  beforeGpu?: () => Promise<(() => void) | void>;
}

/** A needsUser rule that holds for the strict numeric gate instead of the user (only with quality.numericGate on). */
const gateHold = (cfg: LoomConfig, rule: { until?: string }) => rule.until === "numericGate" && !!cfg.quality.numericGate?.enabled;

async function startNumericGate(cfg: LoomConfig, trial: string): Promise<void> {
  const { JobStore } = await import("./jobs.ts");
  const script = path.join(HARNESS_ROOT, "scripts", "numeric-gate.mjs");
  new JobStore(path.join(cfg.stateDir, "jobs")).start({ name: `numgate-${trial}`, cmd: `node --disable-warning=ExperimentalWarning ${JSON.stringify(script)} ${JSON.stringify(cfg.workspace)} --trial ${trial}`, cwd: cfg.workspace });
}

const sh = (cmd: string) => shell(cmd);

async function timed<T>(now: () => number, fn: () => Promise<T>): Promise<[T, number]> {
  const t = now();
  const r = await fn();
  return [r, (now() - t) / 1000];
}

export { focusMeasureCfg } from "./measure.ts";

/**
 * The measure configuration with the first user-approved trade (measure.approvedTrades) whose env regex matches a knob
 * the trial sets differently from the champion (its env diff); unchanged when none matches.
 */
export function approvedTradeCfg(cfg: LoomConfig, envDiff: { set: Record<string, string> } | undefined): LoomConfig {
  const knobs = Object.keys(envDiff?.set ?? {});
  const at = (cfg.measure.approvedTrades ?? []).find((t) => knobs.some((k) => new RegExp(t.env).test(k)));
  return at ? { ...cfg, measure: { ...cfg.measure, approvedTrade: at } } : cfg;
}

/**
 * With a focus's own primary metrics, the default primary metrics it does not name become a non-inferiority guard on
 * commands.perf (named "primary", run first, never skipped): a long-context win must not hide a short-context
 * regression. Its margin is what this machine can resolve, as for a fix: the larger of the noise floor and each
 * metric's calibrated floor.
 */
export function focusGuards(cfg: LoomConfig, focus: string | undefined, floors: Record<string, number> = {}): GuardRegime[] {
  const fp = focus ? cfg.measure.focusPrimary?.[focus] : undefined;
  if (!fp?.length || !cfg.commands.perf) return [];
  const rest = cfg.measure.primary.filter((k) => !fp.includes(k));
  if (!rest.length) return [];
  const marginPct = Math.max(cfg.noiseFloorPct, ...rest.map((k) => floors[k] ?? 0));
  return [{ name: "primary", command: cfg.commands.perf, marginPct, pairs: 3, metrics: rest }];
}

/**
 * Verdict-preserving guard dedupe: if a non-blind guard's metrics were ALREADY measured in the trial's `perf` stage
 * (e.g. `guard long` after `focus=long/longprefill` or `guard c4` after `focus=conc`), with `pairs >= g.pairs` and
 * every metric's entire 95% CI strictly better than `-g.marginPct` (not worse, not even uncertain), skip re-running
 * that exact same workload on the same package. Never skips blind, acceptance, nonExact, `--depth 0`, greedy-tripwire,
 * or `atLeastPct` guards.
 */
export function redundantGuardSkip(
  g: GuardRegime,
  decided: Decided | undefined,
  cfg: LoomConfig,
): string | undefined {
  if (!decided?.comparisons || !g.metrics?.length) return undefined;
  if (g.blind || g.when || (g.atLeastPct && Object.keys(g.atLeastPct).length)) return undefined;
  if (/--depth\s+0\b|--heldout\b/.test(g.command)) return undefined;
  if (/perf_decode\.py/.test(g.command) && !/--temperature\b/.test(g.command)) return undefined;
  let minPairs = Number.POSITIVE_INFINITY;
  for (const k of g.metrics) {
    const c = decided.comparisons[k];
    if (!c || c.pairs < g.pairs || c.verdict === "worse") return undefined;
    const hib = higherIsBetter(k, cfg.measure.direction);
    const lowInBetterDir = hib ? c.ciLowPct : -c.ciHighPct;
    const estInBetterDir = hib ? c.deltaPct : -c.deltaPct;
    if (!(lowInBetterDir > -g.marginPct && estInBetterDir > -g.marginPct)) return undefined;
    if (c.pairs < minPairs) minPairs = c.pairs;
  }
  return `already resolved within -${g.marginPct}% margin in perf (${g.metrics.join(", ")}, n=${minPairs})`;
}

/** Why a trial's focus cannot be used, if it cannot: it must name a benchmark in commands.perfFocus. */
export function focusError(cfg: LoomConfig, input: TryInput): string | undefined {
  if (!input.focus || cfg.commands.perfFocus?.[input.focus]) return undefined;
  const keys = Object.keys(cfg.commands.perfFocus ?? {});
  return `Unknown focus ${input.focus}: ${keys.length ? `use one of ${keys.join(", ")}` : "no commands.perfFocus is configured, so leave focus out"}. Nothing was started.`;
}

/**
 * Research feedback (researchRounds.feedback): a trial that cited research techniques (idea: T5) updates them, kept with
 * its gain, closed with the measured cause, or tried, and the knowledge library's ranking is rewritten.
 */
function withTechniques(d: TrialDeps, input: TryInput, result: TryReport): TryReport {
  const ids = ideaIds(input).filter((id) => /^T\d+$/.test(id));
  const r = d.cfg.researchRounds;
  if (!ids.length || !r.enabled || !r.feedback || ["refused", "repeat", "stacked", "awaiting"].includes(result.status)) return result;
  const list = readTechniques(d.cfg.stateDir);
  const primary = d.cfg.measure.primary.length ? d.cfg.measure.primary : Object.keys(result.comparisons ?? {});
  const gains = Object.entries(result.comparisons ?? {}).filter(([k]) => primary.includes(k)).map(([k, c]) => (higherIsBetter(k) ? c.deltaPct : -c.deltaPct));
  const now = new Date();
  const changed = applyOutcome(list, ids, { trial: result.trial, status: result.status, gainPct: gains.length ? Math.max(...gains) : undefined, cause: result.cause }, now);
  if (!changed.length) return result;
  writeTechniques(d.cfg.stateDir, list);
  try {
    writeBlock(path.resolve(d.cfg.workspace, r.knowledge), list, now);
  } catch {
    // the library is a convenience copy; the technique list is the record
  }
  return { ...result, summary: `${result.summary}\nresearch: ${changed.join("; ")}` };
}

/** The idea ids a trial tries: one, several stacked, or none. */
export const ideaIds = (input: Pick<TryInput, "idea">): string[] => (input.idea === undefined ? [] : Array.isArray(input.idea) ? input.idea : [input.idea]).filter(Boolean);

/** Refusals that need no build: a third lead in a row, or an idea id that is not one of the agent's ideas. */
export function preTrialRefusal(ledger: Ledger, cfg: LoomConfig, input: TryInput): string | undefined {
  if (input.perfExemptReason !== undefined && !input.fix) return "perfExemptReason applies only to a correctness fix (fix: true)";
  if (input.perfExemptReason !== undefined && !input.perfExemptReason.trim()) return "perfExemptReason must say why this fix may be slower";
  // Research techniques (T1, T2, ... in KNOWLEDGE.md) count as ideas too: a trial that cites one updates it.
  const known = new Set([...ledger.notes(["idea"]).map((n) => n.id), ...readTechniques(cfg.stateDir).filter((t) => t.status === "open").map((t) => t.id)]);
  const unknown = ideaIds(input).filter((id) => !known.has(id));
  if (unknown.length) return `${unknown.join(", ")} ${unknown.length > 1 ? "are" : "is"} not one of your recorded ideas or an open research technique (loom_note kind idea, or the T ids in KNOWLEDGE.md)`;
  if (input.lead && input.idea) return "a trial is either your own idea or a lead, not both";
  return (input.lead ? leadStreakBreached(ledger, cfg) : undefined) ?? underMdeRefusal(cfg, ledger, input);
}

/** The input with its env merged onto the champion's (lib/envmerge.ts): what every later step hashes, builds and records. */
export function withChampionEnv(stateDir: string, ledger: Ledger, input: TryInput): TryInput {
  if (input.envDiff) return input;
  const champ = readState(stateDir).champion;
  const { env, diff } = mergeEnv(championEnv(ledger, champ), input.env as Record<string, string | null> | undefined, champ?.label);
  return { ...input, env, envDiff: diff };
}

/** The source hash for an input: source files in scope plus the env knobs. */
export async function trialHash(git: Git, input: TryInput): Promise<string> {
  // A fix is judged differently from a speed change, so the same source tried as a fix is not a repeat.
  // So is a different focus: the same source measured for prefill after a decode trial is a new question.
  return git.sourceHash(JSON.stringify([...Object.entries(input.env ?? {}).sort(), ...(input.fix ? [["(fix)", "1"]] : []), ...(input.perfExemptReason ? [["(perf-exempt)", "1"]] : []), ...(input.focus ? [["(focus)", input.focus]] : [])]));
}

/** A ledger row (or a queued submission) with this exact source and env, if any. */
export function findRepeat(ledger: Ledger, hash: string, queued: Array<{ trial: string; hash: string }> = [], champion?: string): string | undefined {
  const q = queued.find((x) => x.hash === hash);
  if (q) return `already queued as ${q.trial}`;
  // The same tree, undecided against the same champion: measuring it again pools the pairs (poolableRow).
  if (champion && poolableRow(ledger, hash, champion)) return undefined;
  // Only a trial that produced a verdict counts: one that failed for an infrastructure reason (a build or perf command
  // that broke) says nothing about this source, and retrying after the cause is fixed must be possible.
  const prior = ledger.query({ kind: "variant" }).reverse().find((e) => e.conditions?.hash === hash && !e.verdict?.startsWith("failed") && !e.verdict?.startsWith(UNMEASURED));
  return prior ? `already tried as ${prior.label} (${prior.verdict ?? "no verdict"})` : undefined;
}

/**
 * An earlier measurement of this exact source against this champion that did not decide, whose pairs can be pooled.
 * With `where`, only one measured on the same box and SDK: pairs are judged on one box's floors, never mixed.
 */
export function poolableRow(ledger: Ledger, hash: string, champion: string, where?: { box?: string; sdk?: unknown }): LedgerEntry | undefined {
  const row = ledger.query({ kind: "variant" }).reverse().find((e) => e.conditions?.hash === hash && e.rounds?.length);
  if (where && row && ((row.conditions?.box ?? "") !== (where.box ?? "") || (where.sdk !== undefined && row.conditions?.sdk !== where.sdk))) return undefined;
  return row && row.vs === champion && /^(noise|inconclusive|stack:)/.test(row.verdict ?? "") ? row : undefined;
}

/** Allocate a trial id and freeze the source: a commit under refs/loom-distro/trials/<id> that the build reads. */
export async function freeze(d: Pick<TrialDeps, "cfg" | "git">, input: TryInput, hash: string, now: () => number = Date.now, flying: Frozen[] = []): Promise<Frozen> {
  const st = updateState(d.cfg.stateDir, (s) => {
    s.trialSeq = (s.trialSeq ?? 0) + 1;
  });
  const trial = `t${st.trialSeq}`;
  const commit = await d.git.snapshot(`refs/loom-distro/trials/${trial}`, `${trial} ${input.lever}${input.hypothesis ? `: ${input.hypothesis}` : ""}${creditsTrailer(d.cfg.stateDir, input.lead, input.credits)}`);
  const champ = st.champion;
  const head = await d.git.parent(commit);
  return {
    trial,
    hash,
    commit,
    ...(head ? { head } : {}),
    env: input.env ?? {},
    ...(input.envDiff ? { envDiff: input.envDiff } : {}),
    submittedAt: new Date(now()).toISOString(),
    ...(champ ? { base: { label: champ.label, commit: champ.commit } } : {}),
    ...(flying.length ? { flying: flying.map((f) => ({ trial: f.trial, commit: f.commit, base: f.base?.commit, ...(f.head ? { head: f.head } : {}) })) } : {}),
  };
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

function fileMentionsName(text: string, filePath: string): boolean {
  const base = path.basename(filePath);
  const stem = base.replace(/\.[^.]+$/, "");
  if (base.length >= 3 && new RegExp(`\\b${escapeRe(base)}\\b`).test(text)) return true;
  if (stem.length >= 3 && new RegExp(`\\b${escapeRe(stem)}\\b`).test(text)) return true;
  return false;
}

/**
 * Which files in `frozen` are unambiguously carried-over working-tree edits from a failed in-flight trial `f`?
 *
 * Diffs `f.commit` against `f`'s OWN base commit (`f.head`, falling back to `git.parent(f.commit)`), NEVER against
 * `f.base` (the champion commit): when shared commits sit between the champion and HEAD (e.g. inkling2 LoopCD 38cf448
 * on top of champion t103), diffing against `f.base` misattributed those shared-base files to `f` and dropped them
 * from the next trial (t117 -> t118, t109 -> t110).
 *
 * Never drops:
 *  - files already present at `f.commit`'s version in `frozen`'s own committed base;
 *  - any files when `frozen` has no source edits beyond `f.commit` (a sibling env/focus variant sharing `f`'s exact
 *    uncommitted working tree, e.g. inkling2 t117 DB=1 -> t118 DB=0);
 *  - carried files needed by `frozen`'s own `envDiff.set` knobs or referenced (transitively) by `frozen`'s own edits
 *    or env-needed files;
 *  - files with ambiguous attribution (`!fHead` or `fHead` vs `frozenHead` disagree on the file): keeps `frozen`'s
 *    tree as submitted and returns a warning instead of guessing.
 */
async function failedTrialCarry(
  git: Git,
  f: { trial: string; commit: string; base?: string; head?: string },
  frozen: Frozen,
  frozenHead: string | undefined,
): Promise<{ drop: Array<{ file: string; from: string }>; warn?: string }> {
  const fHead = f.head ?? (await git.parent(f.commit));
  if (!fHead) {
    return { drop: [], warn: `warning: skipped dropping ${f.trial}'s changes (missing base commit); kept ${frozen.trial}'s tree as submitted` };
  }
  const theirs = await git.differing(fHead, f.commit);
  if (!theirs.length) return { drop: [] };
  const ownEdits = await git.differing(f.commit, frozen.commit);
  // Same source tree as failed sibling (differing only in env/focus): frozen IS a sibling variant of these edits!
  if (!ownEdits.length) {
    return {
      drop: [],
      warn: `warning: kept ${frozen.trial}'s tree as submitted (sibling variant sharing ${f.trial}'s uncommitted working-tree edits)`,
    };
  }
  const differ = new Set(await git.differing(f.commit, frozen.commit, theirs));
  const carried = theirs.filter((x) => !differ.has(x));
  if (!carried.length) return { drop: [] };

  // Filter out files already in frozen's committed base or with ambiguous base attribution.
  const candidates: string[] = [];
  const ambiguous: string[] = [];
  for (const x of carried) {
    if (frozenHead && !(await git.differing(frozenHead, f.commit, [x])).length) continue;
    if (frozenHead) {
      if (frozenHead !== fHead && (await git.differing(fHead, frozenHead, [x])).length) {
        ambiguous.push(x);
        continue;
      }
    } else if (f.base && fHead !== f.base) {
      ambiguous.push(x);
      continue;
    }
    candidates.push(x);
  }

  // Protect uncommitted working-tree edits that frozen itself depends on via env knobs or code references.
  const keepShared = new Set<string>();
  const keptTexts: string[] = [];
  const knobRes = Object.keys(frozen.envDiff?.set ?? {})
    .filter((k) => k.length >= 2)
    .map((k) => new RegExp(`\\b${escapeRe(k)}\\b`));

  const candTexts = new Map<string, string>();
  for (const x of candidates) {
    const txt = (await git.readFile(f.commit, x)) ?? "";
    candTexts.set(x, txt);
    if (knobRes.some((re) => re.test(txt))) {
      keepShared.add(x);
      keptTexts.push(txt);
    }
  }
  for (const y of ownEdits) {
    const txt = await git.readFile(frozen.commit, y);
    if (txt) keptTexts.push(txt);
  }
  // Transitive closure: if any kept file (frozen's own edits or an env-needed file) mentions a carried file's
  // basename or module stem, keep that carried file too (e.g. gen_inkling2.py importing gen_ink_flash2_near_v2).
  for (let changed = true; changed; ) {
    changed = false;
    for (const x of candidates) {
      if (keepShared.has(x)) continue;
      if (keptTexts.some((txt) => fileMentionsName(txt, x))) {
        keepShared.add(x);
        const txt = candTexts.get(x);
        if (txt) keptTexts.push(txt);
        changed = true;
      }
    }
  }

  const drop = candidates.filter((x) => !keepShared.has(x)).map((file) => ({ file, from: fHead }));
  const warns: string[] = [];
  if (ambiguous.length) {
    warns.push(`warning: ambiguous rebase attribution for ${ambiguous.join(", ")} (${f.trial} vs ${frozen.trial}'s base); kept ${frozen.trial}'s tree as submitted`);
  }
  if (keepShared.size) {
    warns.push(`warning: kept ${[...keepShared].join(", ")} shared with failed sibling ${f.trial} (referenced by ${frozen.trial}'s env or edits)`);
  }
  return { drop, ...(warns.length ? { warn: warns.join("; ") } : {}) };
}

/**
 * Is this candidate still a fair comparison with the champion it will be measured against? (In async mode the agent
 * keeps working while trials run, so a candidate can be built on a state that has since moved; ShinkaEvolve found
 * fully asynchronous proposals go stale.) Judged by file content, not commit ancestry: a candidate frozen while an
 * earlier trial was in flight usually contains that trial's edits, and that is fine if the trial was kept.
 * - stale: the champion changed after it was frozen, and its copy of the files the new champion changed is not the
 *   champion's (it would measure "its change minus the kept one");
 * - carries a rejected change: an in-flight trial it was frozen beside was not kept, and it still holds that trial's
 *   version of the trial's own files (it would measure both changes together).
 */
export async function staleness(git: Git, ledger: Ledger, frozen: Frozen, champ: HarnessState["champion"]): Promise<string | undefined> {
  if (champ?.commit && frozen.base?.commit && frozen.base.commit !== champ.commit) {
    const changedByChampion = await git.differing(frozen.base.commit, champ.commit);
    const behind = await git.differing(champ.commit, frozen.commit, changedByChampion);
    if (behind.length) {
      return `stale: ${frozen.trial} was frozen on ${frozen.base.label}, and ${champ.label} was kept since; its copy of ${behind.join(", ")} is not the champion's, so it would measure your change minus ${champ.label}'s. Take the champion's version of those files (git checkout HEAD -- <files>), keep your own edits, and submit again`;
    }
  }
  const frozenHead = frozen.head ?? (await git.parent(frozen.commit));
  for (const f of frozen.flying ?? []) {
    if (f.trial === frozen.of) continue;
    const row = ledger.query({ kind: "variant" }).find((r) => r.label === f.trial);
    if (!row || !f.base || row.verdict === "better" || row.verdict?.startsWith("fix") || row.verdict?.startsWith("baseline")) continue;
    const { drop } = await failedTrialCarry(git, f, frozen, frozenHead);
    if (drop.length) {
      const carried = drop.map((d) => d.file);
      return `carries a rejected change: ${frozen.trial} still holds ${f.trial}'s version of ${carried.join(", ")}, and ${f.trial} was not kept (${row.verdict?.slice(0, 80)}); it would measure both changes together. Take the champion's version of those files (git checkout HEAD -- <files>) and submit again`;
    }
  }
  return undefined;
}

/**
 * Bring a candidate frozen beside in-flight trials onto the current champion, when its own change does not touch
 * their files: a trial kept since (it lacks that trial's version of its files) or one not kept (it still holds that
 * trial's own edits vs its base) is resolved by restoring those files from the new champion or the failed trial's base.
 * Files belonging to a shared committed base (not introduced by the failed trial itself) are never dropped, and when
 * attribution is ambiguous the candidate's tree is kept as submitted with a warning.
 */
export async function rebaseOntoChampion(git: Git, ledger: Ledger, frozen: Frozen, champ: HarnessState["champion"]): Promise<{ frozen: Frozen; note?: string } | { refuse: string }> {
  if (!champ?.commit || !frozen.base?.commit) {
    const why = await staleness(git, ledger, frozen, champ);
    return why ? { refuse: why } : { frozen };
  }
  const base = frozen.base.commit;
  const frozenHead = frozen.head ?? (await git.parent(frozen.commit));
  const take = new Map<string, string>();
  const why: string[] = [];
  const warnings: string[] = [];
  // Kept since it was frozen: files the champion changed, still at the old version here.
  if (base !== champ.commit) {
    const changedByChampion = await git.differing(base, champ.commit);
    for (const f of await git.differing(champ.commit, frozen.commit, changedByChampion)) {
      if (!(await git.differing(base, frozen.commit, [f])).length) take.set(f, champ.commit);
      else return { refuse: (await staleness(git, ledger, frozen, champ)) ?? `stale: its ${f} differs from both ${frozen.base.label}'s and ${champ.label}'s` };
    }
    if (take.size) why.push(`took ${champ.label}'s version of ${[...take.keys()].join(", ")} (kept while it waited)`);
  }
  // Not kept: drop ONLY files that failed trial itself changed vs its own base (never shared-base commits like
  // inkling2 LoopCD 38cf448, and never the trial it re-measures: qwen35 t99 dropped t92's own change).
  for (const f of frozen.flying ?? []) {
    if (f.trial === frozen.of) continue;
    const row = ledger.query({ kind: "variant" }).find((r) => r.label === f.trial);
    if (!row || !f.base || row.verdict === "better" || row.verdict?.startsWith("fix") || row.verdict?.startsWith("baseline")) continue;
    const { drop, warn } = await failedTrialCarry(git, f, frozen, frozenHead);
    if (warn) warnings.push(warn);
    const added: string[] = [];
    for (const d of drop) {
      if (!take.has(d.file)) {
        take.set(d.file, d.from);
        added.push(d.file);
      }
    }
    if (added.length) why.push(`dropped ${f.trial}'s change to ${added.join(", ")} (${f.trial} was not kept)`);
  }
  // The env too: the newer champion's knobs plus this trial's own change, never the old champion's knobs.
  let env = frozen.env;
  let envDiff = frozen.envDiff;
  let envChanged = false;
  if (frozen.envDiff && frozen.base.label !== champ.label) {
    const next = applyEnvDiff(championEnv(ledger, champ), frozen.envDiff, champ.label);
    envChanged = JSON.stringify(Object.entries(next.env).sort()) !== JSON.stringify(Object.entries(frozen.env).sort());
    if (envChanged) {
      why.push(`env rebuilt on ${champ.label}'s knobs plus its own change`);
      env = next.env;
      envDiff = next.diff;
    }
  }
  if (!take.size && !envChanged) {
    return warnings.length ? { frozen: { ...frozen, flying: [] }, note: warnings.join("; ") } : { frozen };
  }
  const newParent = base !== champ.commit ? champ.commit : (frozenHead ?? champ.commit);
  const sources = [...take.entries()].map(([file, from]) => ({ file, from }));
  const commit = take.size
    ? await git.withFilesFromSources(frozen.commit, newParent, sources, `refs/loom-distro/trials/${frozen.trial}`, `${frozen.trial} rebased onto ${champ.label}`)
    : frozen.commit;
  const hash = crypto.createHash("sha256").update(`${frozen.hash}:${commit}${envChanged ? `:${JSON.stringify(Object.entries(env).sort())}` : ""}`).digest("hex");
  const noteParts = [...why, ...warnings];
  return {
    frozen: { ...frozen, commit, ...(frozenHead && base === champ.commit ? { head: frozenHead } : { head: newParent }), hash, env, ...(envDiff ? { envDiff } : {}), base: { label: champ.label, commit: champ.commit }, flying: [] },
    note: `rebased onto ${champ.label}: ${noteParts.join("; ")}`,
  };
}

/**
 * Run a trial now, start to finish (the synchronous path). Whatever happens, a GPU memory lease taken for it is
 * released (the agent gets its memory back). If the agent server cannot be restored, the verdict is still returned,
 * with a loud warning: a lost verdict costs a whole benchmark, a warning costs a line.
 */
export async function loomTry(d: TrialDeps, input: TryInput): Promise<TryReport> {
  input = withChampionEnv(d.cfg.stateDir, d.ledger, input);
  const paused = holdsWork(d.cfg.stateDir);
  if (paused) return { status: "refused", trial: `t${(readState(d.cfg.stateDir).trialSeq ?? 0) + 1}`, stages: [], summary: `Not started: ${pausedText(paused)}. Nothing was changed; end your turn.` };
  const badFocus = focusError(d.cfg, input);
  if (badFocus) return { status: "refused", trial: `t${(readState(d.cfg.stateDir).trialSeq ?? 0) + 1}`, stages: [], summary: badFocus };
  syncLeverGoals(d.cfg, d.ledger);
  const parkedText = await parkUnderMde(d, input);
  if (parkedText) return { status: "stacked", trial: `t${(readState(d.cfg.stateDir).trialSeq ?? 0) + 1}`, stages: [], summary: parkedText };
  const pre = preTrialRefusal(d.ledger, d.cfg, input);
  if (pre) return { status: "refused", trial: `t${(readState(d.cfg.stateDir).trialSeq ?? 0) + 1}`, stages: [], summary: `Not started: ${pre}. Nothing was changed.` };
  const blocked = streakBlock(d.ledger, d.cfg.rules.streak);
  if (blocked) emitEvent(d.cfg, "plateau", blocked.slice(0, 400));
  if (blocked) return { status: "refused", trial: `t${(readState(d.cfg.stateDir).trialSeq ?? 0) + 1}`, stages: [], summary: blocked };
  const hash = await trialHash(d.git, input);
  const provisional = `t${(readState(d.cfg.stateDir).trialSeq ?? 0) + 1}`;
  const repeat = findRepeat(d.ledger, hash, [], readState(d.cfg.stateDir).champion?.label);
  if (repeat) {
    d.trace?.emit("decision", { trial: provisional, what: "repeat", why: repeat, hash });
    return { status: "repeat", trial: provisional, stages: [], summary: `Repeat: this exact source and env was ${repeat}. Change something before trying again.` };
  }
  const own = d.owned?.();
  const pf = await preflight(d.cfg, d.probe, own?.pids, own?.roots);
  if (!pf.ok) {
    d.trace?.emit("decision", { trial: provisional, what: "refused", why: pf.refusals.join("; ") });
    return { status: "refused", trial: provisional, stages: [], refusals: pf.refusals, summary: `Not started: ${pf.refusals.join("; ")}. Nothing was changed.` };
  }
  return runFrozen(d, input, await freeze(d, input, hash, d.now));
}

/** Synchronous CPU-only pre-submit check (build, no-op, lint, kernels, serve-check) with zero GPU or queue touch. */
export async function checkCandidate(
  d: Pick<TrialDeps, "cfg" | "run" | "git" | "ledger" | "now">,
  input: { env?: Record<string, string | null>; kernels?: string[] } = {},
): Promise<PrecheckResult> {
  const champ = readState(d.cfg.stateDir).champion;
  const merged = withChampionEnv(d.cfg.stateDir, d.ledger, { lever: "check", env: input.env as Record<string, string> | undefined });
  return precheckCandidate({
    cfg: d.cfg,
    run: d.run,
    git: d.git,
    env: merged.env ?? {},
    champion: champ ? { label: champ.label, pkg: champ.pkg, pkgHash: champ.pkgHash } : undefined,
    kernels: input.kernels,
    now: d.now,
  });
}

/** Run an already-frozen trial (used by loomTry and by the background trial runner). */
export async function runFrozen(d: TrialDeps, input: TryInput, frozen: Frozen): Promise<TryReport> {
  const holder: { lease?: Extract<Acquired, { ok: true }>; releaseGpu?: () => void; notes: string[] } = { notes: [] };
  const champCommit = readState(d.cfg.stateDir).champion?.commit;
  let result: TryReport;
  try {
    result = await runTrial(d, input, frozen, holder, 0);
  } catch (e) {
    holder.releaseGpu?.();
    holder.releaseGpu = undefined;
    await releaseLease(d, holder);
    throw e;
  } finally {
    holder.releaseGpu?.();
    holder.releaseGpu = undefined;
    // Only this trial's markers: a calibration or another runner's trial may hold other slots. Clearing busy, boxes[box]
    // and pkgsInUse here too ensures neither an uncaught throw nor post-keep audit leaves a concluded trial in NOW.
    updateState(d.cfg.stateDir, (s) => clearTrialActivity(s, frozen.trial));
    if (!d.box) writeMeasuringMarker(d.cfg.stateDir, workspaceTag(d.cfg.workspace), undefined);
  }
  const warning = await releaseLease(d, holder);
  if (warning) holder.notes.push(`memory: ${warning}`);
  result = await withCleanRoom(d, frozen, champCommit, result);
  // Kept trials raise their own event (kept, fix, baseline); every other verdict is a result a watcher may want.
  if (!["kept", "baseline", "repeat", "awaiting"].includes(result.status)) {
    emitEvent(d.cfg, "result", `${result.trial} ${input.lever}: ${result.status}${result.cause ? ` (${result.cause.slice(0, 200)})` : ""}`, { trial: result.trial, status: result.status });
  }
  result = withLeads(d, input, result);
  result = withTechniques(d, input, result);
  const sn = streakNote(currentStreak(d.ledger), d.cfg.rules.streak);
  if (sn && result.status !== "kept" && result.status !== "baseline") result = { ...result, summary: `${result.summary}\n${sn}` };
  const dn = result.status === "kept" || result.status === "baseline" ? undefined : diversifyNote(d.cfg, d.ledger);
  if (dn) result = { ...result, summary: `${result.summary}\n${dn}` };
  const port = d.cfg.transferCheck.enabled && result.comparisons ? transferSource(input.lever) : undefined;
  const claimed = port && claimedGains(d.cfg, port);
  const rn = port && claimed && reproductionNote(port, claimed, result.comparisons!, d.cfg.transferCheck.minPct);
  if (rn) result = { ...result, summary: `${result.summary}\n${rn}` };
  return holder.notes.length ? { ...result, notes: holder.notes, summary: `${result.summary}\n${holder.notes.join("\n")}` } : result;
}

/**
 * Flag a change whose added lines match code the scouts fetched (lib/scout.ts): leads are ideas, and the agent should
 * never have had the source's code. A flag, not a rejection: a human decides.
 */
async function withCleanRoom(d: TrialDeps, frozen: Frozen, champCommit: string | undefined, result: TryReport): Promise<TryReport> {
  if (!champCommit || result.status === "repeat" || result.status === "refused") return result;
  const added = await d.git.addedLines(champCommit, frozen.commit).catch(() => []);
  const o = overlap(d.cfg, added);
  if (!o.flagged) return result;
  d.trace?.emit("decision", { trial: frozen.trial, what: "clean-room", matched: o.matched, longestRun: o.longestRun, urls: o.urls });
  const note = `clean room: ${o.matched} added lines (a run of ${o.longestRun}) match code fetched by the scouts from ${o.urls.slice(0, 3).join(", ")}. Leads are ideas only: rewrite this from the idea in your own code.`;
  return { ...result, notes: [...(result.notes ?? []), note], summary: `${result.summary}\n${note}` };
}

/** Record what happened to the lead this trial tried, and offer the next leads with the result. */
function withLeads(d: TrialDeps, input: TryInput, result: TryReport): TryReport {
  const dir = d.cfg.stateDir;
  // A new champion or profile changes the map: new large levers become goals now.
  const goals = syncLeverGoals(d.cfg, d.ledger);
  if (goals.length) result = { ...result, summary: `${result.summary}\nNew lever goal${goals.length > 1 ? "s" : ""} in the queue (large levers go first): ${goals.map((g) => `${g.id} ${g.title}`).join("; ")}.` };
  if (input.lead && result.status !== "repeat" && result.status !== "refused" && result.status !== "unmeasured") {
    recordLead(dir, input.lead, result.status === "kept" ? "kept" : "tried", { trial: result.trial, reason: result.cause });
    // Why it did not work is what the research planner needs to aim the next search (lib/research.ts).
    if (result.status !== "kept") result = { ...result, summary: `${result.summary}\nRecord what this taught about ${input.lead} (did it engage? what blocks it?): loom_lead ${input.lead} action outcome reason "...".` };
  }
  // Offer anything only with a measured result: a refusal, repeat, no-op or early failure is not a moment to change course.
  if (!d.cfg.leads.perDelivery || !result.stages.some((s) => s.name === "perf" && s.ok)) return result;
  // A high-value lead left untried for several trials is news for the supervisor (once per lead).
  const stale = staleHighValue(dir, d.ledger, d.cfg).filter((s) => !(readState(dir).staleLeads ?? []).includes(s.lead.id));
  for (const s of stale) {
    updateState(dir, (st) => {
      st.staleLeads = [...(st.staleLeads ?? []), s.lead.id];
    });
    emitEvent(d.cfg, "high-value-lead", `${s.lead.id} (${s.lead.title}${s.lead.expectedGain ? `, expected ${JSON.stringify(s.lead.expectedGain.pct)}% on ${s.lead.expectedGain.metric}` : ""}) has waited ${s.waited} trials untried`, { lead: s.lead.id });
  }
  if (stale.length) result = { ...result, summary: `${result.summary}\nHigh-value lead${stale.length > 1 ? "s" : ""} waiting: ${stale.map((s) => `${s.lead.id} (${s.lead.title})`).join("; ")}: loom_lead <id>.` };
  // The pre-registered review of the own-ideas policy, once.
  const review = policyReview(d.ledger, d.cfg.leads.reviewAfter);
  if (review && !readState(dir).policyReviewed) {
    updateState(dir, (s) => {
      s.policyReviewed = new Date().toISOString();
    });
    emitEvent(d.cfg, "policy-review", review);
  }
  const champ = readState(dir).champion?.label;
  if (d.cfg.leads.delivery === "push") {
    // Ranked against the current hot spots: the champion's profile (after a keep, that is this trial's).
    const rows = d.ledger.query({ kind: "variant" });
    const top = (rows.filter((r) => r.label === champ && r.profileTop).at(-1) ?? rows.filter((r) => r.profileTop).at(-1))?.profileTop ?? [];
    const offer = deliverLeads(dir, d.cfg.leads.perDelivery, top, undefined, (l: Lead) => !leadLocked(dir, d.ledger, d.cfg, l));
    return offer ? { ...result, summary: `${result.summary}\n${offer}` } : result;
  }
  // Pull: nothing pushed; after a keep or on a streak, the next candidates by expected gain (titles and scores only).
  if (!(result.status === "kept" || currentStreak(d.ledger).count >= 2)) return result;
  const cs = rankCandidates(dir, d.ledger, d.cfg, champ).filter((c) => !c.masked).slice(0, 3);
  if (!cs.length) return result;
  return { ...result, summary: `${result.summary}\n${formatCandidates(cs, 3)}\n(leads: loom_lead <id>; your ideas: loom_try with idea: <id>)` };
}

async function releaseLease(d: TrialDeps, holder: { lease?: Extract<Acquired, { ok: true }> }): Promise<string | undefined> {
  if (!holder.lease) return undefined;
  const lease = holder.lease;
  holder.lease = undefined;
  try {
    const rep = await lease.release();
    d.trace?.emit("memshare", { phase: "released", mode: rep.mode, swapS: rep.swapS, warmS: rep.warmS });
    return rep.mode === "swapped" ? rep.note : undefined;
  } catch (e) {
    const msg = String((e as Error).message ?? e);
    d.trace?.emit("memshare", { phase: "release-failed", error: msg.slice(0, 300) });
    return `WARNING: the agent server could not be restored (${msg}). Restart it with the configured agent.startCmd before continuing.`;
  }
}

async function runTrial(d: TrialDeps, input: TryInput, frozen: Frozen, holder: { lease?: Extract<Acquired, { ok: true }>; releaseGpu?: () => void; notes: string[] }, gpuAttempt = 0): Promise<TryReport> {
  const { run, ledger, git, probe } = d;
  // Decided on the focus's own primary metrics when it has them (measure.focusPrimary), and under a user-approved trade
  // when the trial sets its knob (measure.approvedTrades).
  const cfg = approvedTradeCfg(focusMeasureCfg(d.cfg, input.focus), frozen.envDiff);
  const now = d.now ?? Date.now;
  const sleep = d.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const state = readState(cfg.stateDir);
  const champ0 = state.champion;
  const trial = frozen.trial;
  const origFrozen = frozen;
  let hash = frozen.hash;
  let env = frozen.env;
  const stages: StageRecord[] = [];
  const emit = (type: string, f: Record<string, unknown>) => d.trace?.emit(type, { trial, ...f });

  const waitForGpu = async () => {
    const own = d.owned?.();
    const pf = await preflight(cfg, probe, own?.pids, own?.roots, {
      sleep,
      stepS: 10,
      maxS: cfg.gpu.queueWaitMin * 60,
      waitHard: true,
      onWait: (why) => {
        emit("decision", { what: "waiting for the GPU", why: why.join("; ") });
        updateState(cfg.stateDir, (s) => {
          if (d.box) s.boxes = { ...(s.boxes ?? {}), [d.box]: { trial, stage: "waiting for the GPU", since: new Date(now()).toISOString() } };
          else s.busy = `${trial} ${input.lever} (waiting for the GPU: ${why[0]})`;
        });
      },
    });
    updateState(cfg.stateDir, (s) => {
      if (d.box) {
        if (s.boxes?.[d.box]?.trial === trial && s.boxes[d.box].stage === "waiting for the GPU") delete s.boxes[d.box];
      } else if (s.busy?.startsWith(`${trial} ${input.lever} (waiting for the GPU`)) delete s.busy;
    });
    return pf;
  };
  // Without beforeGpu (synchronous loomTry), check GPU availability up front as before. With beforeGpu (async runner),
  // ALL CPU stages (rebase, build, no-op, lint, kernels, serve-check) finish BEFORE taking the GPU lock or waiting for the GPU.
  if (!d.beforeGpu) {
    const pf = await waitForGpu();
    if (!pf.ok) {
      emit("decision", { what: "refused", why: pf.refusals.join("; ") });
      return { status: "refused", trial, stages, refusals: pf.refusals, summary: `Not started: waited ${cfg.gpu.queueWaitMin} min and the GPU is still not free (${pf.refusals.join("; ")}). The frozen source is kept as refs/loom-distro/trials/${trial}; submit again when it is.` };
    }
  }

  // The toolchain a local trial builds and serves with must be the configured SDK, or its numbers are mislabelled.
  const sdkBad = !d.box && cfg.trial.sdkPreflight ? sdkMismatch(cfg.venv, { ...process.env, ...localEnv(cfg) }) : undefined;
  if (sdkBad) {
    emit("decision", { what: "refused", why: `sdk: ${sdkBad}` });
    emitEvent(cfg, "infra", `local SDK mismatch, ${trial} not started: ${sdkBad}`);
    return { status: "refused", trial, stages, cause: `sdk: ${sdkBad}`, summary: `Not started: the harness's toolchain is wrong, not your change (${sdkBad}). Nothing was changed; the frozen source is kept as refs/loom-distro/trials/${trial}. The supervisor is told; submit again once it is fixed.` };
  }

  // Novelty (ShinkaEvolve-style): a change nearly the same as a recent unkept one, with the same env, is refused.
  const diffSig = champ0?.commit ? diffSignature(await git.addedLines(champ0.commit, frozen.commit).catch(() => [])) : [];
  const twin = nearDuplicate(ledger, diffSig, env, cfg.leads.novelty);
  // A fix is resubmitted on purpose (after a gate or a rule changed), and a stack contains its members by design (t88,
  // the s4+s10 stack, was refused as a twin of t83): neither is refused as a duplicate.
  if (twin && !input.fix && !input.stack?.length && !input.rerun) {
    const why = `near-duplicate: this change is nearly the same as ${twin.label} (${twin.verdict?.slice(0, 80)}). Try a different approach; for a parameter sweep, use env knobs`;
    emit("decision", { what: "near-duplicate", of: twin.label });
    return { status: "refused", trial, stages, cause: why, summary: `Not measured: ${why}. Nothing was changed.` };
  }
  const rebased = await rebaseOntoChampion(git, ledger, frozen, champ0);
  if ("refuse" in rebased) {
    emit("decision", { what: "stale", why: rebased.refuse });
    return { status: "refused", trial, stages, cause: rebased.refuse, summary: `Not measured: ${rebased.refuse}. Nothing was changed; the frozen source is kept as refs/loom-distro/trials/${trial}.` };
  }
  if (rebased.note) {
    frozen = rebased.frozen;
    hash = frozen.hash;
    env = frozen.env;
    holder.notes.push(rebased.note);
    emit("decision", { what: "rebased", why: rebased.note });
  }

  const pkgRoot = path.join(cfg.stateDir, "pkgs");
  const pkg = path.join(pkgRoot, hash.slice(0, 10));
  // A box runner reports what it does under boxes.<name>: busy and measuring are about this machine's GPU.
  updateState(cfg.stateDir, (s) => {
    if (d.box) s.boxes = { ...(s.boxes ?? {}), [d.box]: { trial, since: new Date(now()).toISOString() } };
    else s.busy = `${trial} ${input.lever}`;
    s.pkgsInUse = { ...(s.pkgsInUse ?? {}), [trial]: [path.basename(pkg), ...(champ0?.pkg ? [path.basename(champ0.pkg)] : [])] };
  });
  let releaseCpu: (() => void) | undefined;
  const clearMine = (s: HarnessState) => {
    if (d.box) delete s.boxes?.[d.box];
    else delete s.busy;
    delete s.pkgsInUse?.[trial];
  };
  const stop = async (r: TryReport) => {
    releaseCpu?.();
    if (!d.box) writeMeasuringMarker(cfg.stateDir, workspaceTag(cfg.workspace), undefined);
    // Stage tasks of this trial (trial.spread) stop with it: a speculative gate still running elsewhere is killed.
    if (cfg.trial.spread?.enabled) {
      cancelTrial(cfg.stateDir, trial);
      clearTrial(cfg.stateDir, trial, true);
    }
    updateState(cfg.stateDir, clearMine);
    return r;
  };
  // Package garbage collection keeps the current champion and baseline (another runner may have kept one since this
  // trial started) and what other running trials still measure.
  const gc = (keep: Set<string>) => {
    const st = readState(cfg.stateDir);
    const others = Object.entries(st.pkgsInUse ?? {}).filter(([t]) => t !== trial).flatMap(([, p]) => p);
    const current = [st.champion?.pkg, st.baseline?.pkg, st.promotion?.confirmed?.pkg, ...(st.promotion?.provisional ?? []).map((p) => p.pkg), ...Object.values(st.pendingApproval ?? {}).map((p) => p.pkg)].filter((p): p is string => !!p).map((p) => path.basename(p));
    // Protect: champion/baseline, other running trials, unreleased finished champions, explicit pkg-pins, and any
    // package referenced by a running job or GPU lock holder (prevents pruning during in-flight card/release jobs).
    gcPackages(pkgRoot, new Set([...keep, ...others, ...current, ...unreleasedFinishedPkgs(cfg, ledger), ...protectedPackageNames(cfg.stateDir)]));
  };
  fs.mkdirSync(pkgRoot, { recursive: true }); // a build command may log beside {pkg} before it creates it
  // The frozen source, for builds that must not see edits made after submission ({src} in command templates).
  const src = path.join(cfg.stateDir, "trees", trial);
  await git.exportTo(frozen.commit, src);
  const vars = { label: trial, pkg, src, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, hash: hash.slice(0, 10) };
  let curStage: string | undefined;
  const measuring = (stageName: string | undefined, detail?: string) => {
    curStage = stageName;
    updateState(cfg.stateDir, (s) => {
      if (d.box) {
        const prev = s.boxes?.[d.box];
        const since = prev?.trial === trial && prev.stage === stageName ? prev.since : new Date(now()).toISOString();
        s.boxes = { ...(s.boxes ?? {}), [d.box]: { trial, stage: stageName, since, ...(detail ? { detail } : {}), at: new Date(now()).toISOString() } };
      } else setMeasuring(s, trial, stageName, new Date(now()), detail);
    });
    // Local timed work, visible to the other workspaces' quiet checks (lib/lockroot.ts).
    if (!d.box) writeMeasuringMarker(cfg.stateDir, workspaceTag(cfg.workspace), stageName ? { trial, stage: stageName, since: new Date(now()).toISOString() } : undefined);
  };
  // Which run of which pair (and guard) is going, and the time left at this stage's pace: shown in status.
  const onRun = () => progressTracker((text) => curStage && measuring(curStage, text));
  const before = await listProcs(run).catch(() => []);
  // Tagged with the workspace: another workspace's trial t12 is not ours (lib/lockroot.ts markerIsOurs).
  const marker = `${workspaceTag(cfg.workspace)}:${trial}-${process.pid}`;
  // A box trial gets the box's own venv from its env lines; a local one the configured venv first (localEnv).
  const cmdEnv = { ...(d.box ? commandEnv() : localEnv(cfg)), ...env, [RUN_MARKER]: marker };
  // With boxes, a box runner may be building here: every local timed run (perf, confirm, guards) waits for it first.
  // A non-exact trial's pairs each run at their own seed (measure.varySeed): its CI then covers seed variance too.
  const seedEnv = (pair?: number): Record<string, string> => (cfg.measure.varySeed === "nonExact" && !input.exact && pair !== undefined ? { LOOM_PERF_SEED: String(cfg.measure.seedBase + pair) } : {});
  const cpuQuiet = !d.box && cfg.boxes.some((b) => b.enabled) ? () => waitCpuQuiet(cfg.stateDir, sleep) : undefined;
  // The benchmark for the paired rounds: the trial's focus, else the default.
  const perfCmd = (input.focus && cfg.commands.perfFocus?.[input.focus]) || cfg.commands.perf;
  let cause: string | undefined;
  let gateResult: "pass" | "fail" | "not-run" = "not-run";
  let profileTop: Array<{ name: string; sharePct: number; msPerToken?: number }> | undefined;
  let sideEffectNote: string | undefined;
  let kernelNote: string | undefined;
  const limiters: Record<string, string> = {};
  let profileFamilies: LedgerEntry["profileFamilies"];
  let guardRuns: LedgerEntry["guards"];
  // Registered generator choices the build took from the environment (lib/cleanchoices.ts): the package is not publishable.
  let dirty: string[] = [];
  let profileOverheadPct: number | undefined;
  let candSide: ProfileSide | undefined;
  let champSide: ProfileSide | undefined;
  let mechanismLines: string[] | undefined;
  let mechanismExact: boolean | undefined;
  // Declared before cardFields, which a failure at any stage may call.
  let rounds: Round[] = [];
  // The perf stage's comparisons, for a trial stopped after it (a guard, the gate): what it measured is still news.
  let measured: Record<string, PairedComparison> | undefined;
  let pkgHash: string | undefined;
  // What a lever card needs, recorded with every trial row (docs/learning-across-runs.md).
  const cardFields = async () => {
    let scope: string[] | undefined;
    if (champ0?.commit) scope = await git.changedBetween(champ0.commit, frozen.commit).catch(() => undefined);
    return {
      principle: input.principle,
      hypothesis: input.hypothesis,
      mechanism: input.mechanism,
      ...(input.artifact ? { artifact: input.artifact } : {}),
      knobs: effectiveKnobs(cfg.commands.build, env),
      scope,
      profileTop,
      ...(guardRuns ? { guards: guardRuns } : {}),
      ...(dirty.length ? { dirtyChoices: dirty } : {}),
      sideEffects: sideEffectNote,
      vs: champ0?.label,
      ...(mechanismLines?.length ? { probe: mechanismLines.join("; ") } : {}),
      focus: input.focus,
      ...(ideaIds(input).length ? { ideas: ideaIds(input) } : {}),
      kernels: input.kernels,
      limiters: Object.keys(limiters).length ? limiters : undefined,
      diffSig: diffSig.length ? diffSig : undefined,
      profileFamilies,
      profileOverheadPct,
      gate: gateResult,
      lead: input.lead,
      credits: ((c) => (c.length ? c : undefined))(mergeCredits(input.lead ? leadStates(cfg.stateDir).get(input.lead)?.lead.credits : undefined, input.credits)),
      // Every measured round (primary metrics, start temperatures, start time), so noise can be diagnosed later.
      rounds: rounds.length ? compactRounds(rounds, cfg) : undefined,
    };
  };

  const stage = async (name: string, fn: () => Promise<{ ok: boolean; detail?: string; full?: string }>): Promise<boolean> => {
    const [r, seconds] = await timed(now, fn);
    const rec: StageRecord = { name, ok: r.ok, seconds, detail: r.detail };
    stages.push(rec);
    const art = r.full && d.trace ? d.trace.artifact(`${trial}-${name}`, r.full) : undefined;
    emit("stage", { name, ok: r.ok, seconds, detail: r.detail, artifact: art });
    if (!r.ok) cause = `${name}: ${r.detail ?? "failed"}`;
    return r.ok;
  };
  const runTemplate = async (tpl: string, extra: Record<string, string> = {}, timeoutMs = 3_600_000, envExtra: Record<string, string> = {}) =>
    run(...sh(fillTemplate(tpl, { ...vars, ...extra })), { cwd: cfg.workspace, env: { ...cmdEnv, ...envExtra }, timeoutMs, reapOnExit: true, memoryMax: cfg.jobs?.memoryMaxGB });

  const finishFailed = async (failedAs: Status): Promise<TryReport> => {
    // The box dropped the ssh connection (trial.boxRetry): the network, not the change; re-queued at the front.
    const dropped = !!d.box && !!cfg.trial.boxRetry?.enabled && sshDropped(cause);
    const status: Status = dropped ? "unmeasured" : failedAs;
    await cleanup();
    const verdictPrefix =
      status === "unmeasured" ? UNMEASURED : status === "failed" ? "failed" : status === "rework" ? "rework" : "rejected";
    const row = ledger.append({
      kind: "variant", label: trial, env, ...(frozen.envDiff ? { envDiff: frozen.envDiff } : {}), conditions: { ...(d.conditions?.() ?? {}), hash }, stages, verdict: `${verdictPrefix}: ${cause}`,
      ...(await cardFields()),
    });
    // Nothing was learned about the change when the harness could not measure it.
    if (status !== "unmeasured") {
      ledger.append({
        kind: "lever",
        source: "harness",
        lever: input.lever,
        outcome: status === "rework" ? "open" : "rejected",
        reason: cause,
        evidence: `${trial} ${row.id}`,
      });
    }
    if (status === "rejected") {
      recordTrialClosedDoor(cfg, {
        trial,
        lever: input.lever,
        knobs: frozen.envDiff?.set,
        kernels: input.kernels,
        newKernels: input.dispatched,
        outcome: "rejected",
        cause,
        comparisons: measured,
        focus: input.focus,
        mechanism: input.mechanism,
      });
    }
    const snap = frozen.commit;
    fs.rmSync(src, { recursive: true, force: true });
    gc(new Set([...(state.champion?.pkg ? [path.basename(state.champion.pkg)] : []), ...(state.baseline?.pkg ? [path.basename(state.baseline.pkg)] : [])]));
    emit("decision", { what: status === "rework" ? "rework" : "rejected", why: cause, snapshot: snap });
    const perf = measured ? Object.entries(measured).map(([k, c]) => `\n  ${k}: ${c.base.toFixed(2)} -> ${c.cand.toFixed(2)} (${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}], ${c.verdict}, n=${c.pairs})`).join("") : "";
    const retry = dropped ? await requeueAfterBoxDrop({ cfg, git, trial, input, frozen, box: d.box!, now }).catch((e: Error) => `not re-queued: ${e.message.slice(0, 200)}`) : "";
    if (dropped) emitEvent(cfg, "infra", `${trial} ${input.lever}: box ${d.box} dropped the ssh connection (${(cause ?? "").slice(0, 300)}): ${retry}`, { trial, box: d.box });
    const head =
      dropped && retry.startsWith("re-queued")
        ? `Could not measure (${cause}): box ${d.box} dropped the ssh connection, not a verdict on the change. ${retry[0].toUpperCase()}${retry.slice(1)}: do not submit it again yourself.`
        : status === "unmeasured"
          ? `Could not measure (${cause}): a harness problem, not a verdict on the change. ${dropped && retry ? `${retry}. ` : ""}Once it is fixed, submit the same source again (no repeat check).`
          : status === "rework"
            ? `Rework (not a closed door; K=3 rebuild budget): ${cause}.`
            : `${status === "failed" ? "Failed" : "Rejected"} at ${cause}.`;
    return stop({ status, trial, stages, cause, comparisons: measured, summary: `${head} Champion unchanged. Your working tree is as you left it (snapshot saved as refs/loom-distro/trials/${trial}).${perf ? `\nmeasured before that:${perf}` : ""}` });
  };
  const cleanup = async () => {
    // Stop only GPU processes that appeared during this trial; never anything that was already running.
    const after = await listProcs(run).catch(() => []);
    for (const p of ourNewGpuProcs(before, after, marker)) await stopPid(run, p.pid).catch(() => undefined);
  };

  // 3. Build. A box runner builds here: it waits until the local runner is not measuring, and holds the CPU lock
  // through the kernel reports so a local measurement does not start meanwhile (lib/box.ts).
  if (d.box && (cfg.commands.build || cfg.commands.compile)) {
    releaseCpu = await cpuLock(cfg.stateDir, `${d.box} ${trial} build`, () => !readState(cfg.stateDir).measuring, sleep);
  }
  if (cfg.commands.build) {
    if (!(await stage("build", async () => {
      const envErr = buildEnvSdkMismatch(cfg);
      if (envErr) return { ok: false, detail: envErr, full: envErr };
      const r = await runTemplate(cfg.commands.build!, {}, stageTimeoutMs(cfg, "build"));
      return { ok: r.code === 0, detail: r.code === 0 ? undefined : tailText(r.stderr || r.stdout, 400), full: r.stdout + r.stderr };
    }))) return finishFailed("failed");
    dirty = dirtyChoices(pkg);
    // A change that does not change the package cannot change speed: say so instead of benchmarking it.
    pkgHash = hashDir(pkg);
    const champHash = state.champion ? (state.champion.pkgHash ?? (state.champion.pkg && state.champion.pkg !== pkg ? hashDir(state.champion.pkg) : undefined)) : undefined;
    if (pkgHash && champHash === pkgHash) {
      cause = "no-op: the built package is byte-identical to the champion's, so this change cannot affect speed (an env knob the build ignores, or an edit outside what is built). Nothing was measured";
      emit("decision", { what: "no-op", pkgHash });
      return finishFailed("rejected");
    }
  }

  // 3b. Lint (quality.lint): hazards that pass every output test, judged against what the champion already has.
  if (cfg.quality.lint && cfg.commands.build) {
    if (!(await stage("lint", async () => {
      if (cfg.commands.lint) {
        const r = await runTemplate(cfg.commands.lint, { champion: champ0?.pkg ?? "none" });
        return { ok: r.code === 0, detail: r.code === 0 ? undefined : tailText(r.stdout + r.stderr, 600), full: r.stdout + r.stderr };
      }
      // A lint that cannot run, or has nothing to compare with, reports and passes: only a new hazard rejects.
      try {
        const opts = { exactKernels: String(cfg.quality.exactKernels ?? ""), twins: Array.isArray(cfg.quality.twins) ? cfg.quality.twins : [] };
        const found = lintPackage(pkg, opts);
        if (!found) return { ok: true, detail: "no program/*.loom in the package: nothing to lint" };
        const champLint = champ0?.pkg ? lintPackage(champ0.pkg, opts) : undefined;
        if (!champLint) return { ok: true, detail: `${found.length} finding(s), not judged: ${champ0 ? `the champion's package ${champ0.pkg ?? ""} has no program to compare with` : "no champion yet"}`, full: found.map((f) => f.text).join("\n") };
        const fresh = newFindings(found, champLint);
        if (!fresh.length) return { ok: true, detail: `no new findings${found.length ? ` (${found.length} the champion already has)` : ""}` };
        return { ok: false, detail: `${fresh.length} new: ${fresh.slice(0, 3).map((f) => f.text).join("; ")}${fresh.length > 3 ? "; ..." : ""}`, full: fresh.map((f) => f.text).join("\n") };
      } catch (e) {
        return { ok: true, detail: `lint could not run: ${(e as Error).message.slice(0, 200)}` };
      }
    }))) return finishFailed("rejected");
  }

  // 3c. Absolute command.concurrent hazard lint (lib/conclint.ts, K0; CPU-only, before GPU lock).
  if (cfg.quality.concLint && cfg.commands.build) {
    if (!(await stage("conc-lint", async () => {
      const r = lintConcurrentPackage(pkg);
      return {
        ok: r.ok,
        detail: r.ok
          ? `0 hazards across ${r.blocks} concurrent block(s)`
          : `${r.hazards.length} hazard(s): ${r.hazards.slice(0, 5).map((h) => h.detail).join("; ")}`,
        full: r.hazards.map((h) => h.detail).join("\n"),
      };
    }))) return finishFailed("rejected");
  }

  // 4. Kernel resource budgets (seconds; catches a spill or VGPR blow-up before any bench).
  if (cfg.commands.compile && input.kernels?.length) {
    if (!(await stage("kernels", async () => {
      const sym = validateKernelSymbols(pkg, input.kernels);
      if (!sym.ok) return { ok: false, detail: sym.detail };
      const bad: string[] = [];
      const lines: string[] = [];
      const compileTimeout = stageTimeoutMs(cfg, "compile");
      // The champion's build of the same kernel, compiled once per champion package, for an instruction-level diff.
      const champReport = async (k: string) => {
        if (!champ0?.pkg) return undefined;
        const dir = path.join(cfg.stateDir, "kernel-reports");
        fs.mkdirSync(dir, { recursive: true });
        const file = path.join(dir, `${champ0.pkgHash ?? champ0.label}-${k}.json`);
        if (!fs.existsSync(file)) {
          const r = await runTemplate(cfg.commands.compile!, { kernel: k, report: file, pkg: champ0.pkg }, compileTimeout);
          if (r.code !== 0) return undefined; // a kernel the champion does not have
        }
        try {
          return parseCompileReport(JSON.parse(fs.readFileSync(file, "utf-8")), k);
        } catch {
          return undefined;
        }
      };
      for (const k of input.kernels!) {
        const report = path.join(cfg.stateDir, `report-${trial}-${k}.json`);
        const r = await runTemplate(cfg.commands.compile!, { kernel: k, report }, compileTimeout);
        if (r.code !== 0) return { ok: false, detail: `compile ${k} failed: ${tailText(r.stderr, 300)}` };
        let res;
        try {
          res = parseCompileReport(JSON.parse(fs.readFileSync(report, "utf-8")), k);
        } catch {
          return { ok: false, detail: `no compile report for ${k}` };
        }
        const prev = await champReport(k);
        bad.push(...checkBudgets(k, res, cfg.budgets, prev));
        if (res.limiter) limiters[k] = res.limiter;
        lines.push(`${k}${prev ? "" : " (new)"}: ${diffResources(prev, res)}`);
      }
      kernelNote = lines.length ? `kernels (vs champion, static):\n${lines.map((l) => `  ${l}`).join("\n")}` : undefined;
      return { ok: bad.length === 0, detail: bad.length ? bad.join("; ") : lines.join("; ").slice(0, 400) };
    }))) return finishFailed("rejected");
  }

  // 4b. Serve-path compile check (CPU-only, before GPU lock): catches VGPR/occupancy/registration mismatches before perf.
  if (cfg.commands.serveCheck && cfg.commands.build) {
    if (!(await stage("serve-check", async () => runServeCheck(run, cfg, vars, cmdEnv)))) return finishFailed("rejected");
  }

  releaseCpu?.();
  // 5. Everything from here uses the GPU: check hardware-fault latch first, then acquire the GPU lock.
  const latch = readFaultLatch(cfg.stateDir, d.box ?? "local");
  if (latch) {
    cause = `gpu fault latch active on ${latch.box} (since ${latch.at}): ${latch.reason}`;
    return finishFailed("unmeasured");
  }
  if (d.beforeGpu) {
    const rel = await d.beforeGpu();
    holder.releaseGpu = typeof rel === "function" ? rel : undefined;
    // If another trial became champion while we waited for the GPU lock, release the lock and re-rebase/rebuild on CPU.
    const champNow = readState(cfg.stateDir).champion;
    if (champNow?.commit !== champ0?.commit && gpuAttempt < 2) {
      holder.releaseGpu?.();
      holder.releaseGpu = undefined;
      fs.rmSync(src, { recursive: true, force: true });
      updateState(cfg.stateDir, clearMine);
      return runTrial(d, input, origFrozen, holder, gpuAttempt + 1);
    }
    const pf = await waitForGpu();
    if (!pf.ok) {
      fs.rmSync(src, { recursive: true, force: true });
      emit("decision", { what: "refused", why: pf.refusals.join("; ") });
      return stop({ status: "refused", trial, stages, refusals: pf.refusals, summary: `Not started: waited ${cfg.gpu.queueWaitMin} min and the GPU is still not free (${pf.refusals.join("; ")}). The frozen source is kept as refs/loom-distro/trials/${trial}; submit again when it is.` });
    }
  }
  if (d.gpu && (cfg.commands.unit || cfg.commands.perf || cfg.commands.gate)) {
    const need = readCommittedBytes(champ0?.pkg) ?? undefined;
    const got = await d.gpu.acquire(need);
    if (!got.ok) {
      emit("decision", { what: "refused", why: got.reason });
      return stop({ status: "refused", trial, stages, refusals: [got.reason], summary: `Not measured: ${got.reason} The build is kept; call loom_try again once memory is available.` });
    }
    holder.lease = got;
    if (got.report.mode !== "none" && got.report.mode !== "coexist") holder.notes.push(`memory: ${got.report.note}`);
  }

  // 5a. Fix mode: the champion must be broken now, by the same checks the candidate must pass. Checked first, so a
  // healthy champion costs no measurement.
  const champ0Pkg = champ0?.pkg;
  let champBroken: string | undefined;
  const fixMode = !!input.fix && !!champ0;
  if (fixMode) {
    if (!cfg.commands.gate && !cfg.commands.scenarios) {
      cause = "fix mode needs commands.gate or commands.scenarios to show the champion is broken; none is configured";
      return finishFailed("rejected");
    }
    const champSrc = path.join(cfg.stateDir, "trees", `${trial}-champion`);
    if (!(await stage("champion-check", async () => {
      if (!champ0Pkg || !champ0.commit) return { ok: false, detail: "the champion has no package or commit to check" };
      await git.exportTo(champ0.commit, champSrc);
      const failed: string[] = [];
      const logs: string[] = [];
      if (cfg.commands.gate) {
        const r = await runTemplate(cfg.commands.gate, { pkg: champ0Pkg, src: champSrc });
        const j = lastJson(r.stdout);
        logs.push(r.stdout + r.stderr);
        if (!(r.code === 0 && (j?.verdict === undefined || String(j.verdict).toUpperCase() === "PASS"))) failed.push(`gate: ${tailText(r.stdout + r.stderr, 200)}`);
      }
      if (cfg.commands.scenarios) {
        const r = await runTemplate(cfg.commands.scenarios, { pkg: champ0Pkg, src: champSrc });
        const j = lastJson(r.stdout);
        logs.push(r.stdout + r.stderr);
        if (!(r.code === 0 && String(j?.verdict ?? "").toUpperCase() === "PASS")) {
          failed.push(`scenarios: ${Array.isArray(j?.failures) && j.failures.length ? j.failures.slice(0, 2).join("; ") : tailText(r.stdout + r.stderr, 200)}`);
        }
      }
      fs.rmSync(champSrc, { recursive: true, force: true });
      if (!failed.length) return { ok: false, detail: `the champion ${champ0.label} passes the gate and scenarios now, so there is nothing to fix: run a normal trial (it must be faster to be kept)` };
      champBroken = failed.join(" | ");
      return { ok: true, detail: `the champion ${champ0.label} fails: ${champBroken.slice(0, 300)}`, full: logs.join("\n") };
    }))) return finishFailed("rejected");
  }

  // 5b. Unit tests.
  if (cfg.commands.unit) {
    if (!(await stage("unit", async () => {
      const r = await runTemplate(cfg.commands.unit!);
      return { ok: r.code === 0, detail: r.code === 0 ? undefined : tailText(r.stdout + r.stderr, 400), full: r.stdout + r.stderr };
    }))) return finishFailed("rejected");
  }

  // 6. Perf against the champion: interleaved rounds from a cool start, decided pair by pair.
  const champ = state.champion;
  let decided: Decided | undefined;
  let baselineMetrics: Record<string, number> = {};
  // This machine's measured resolution (A/A calibration), if it has been calibrated.
  const cal = readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv), d.box));
  const floors = floorsFrom(cal, cfg);
  // trial.spread.gate (lib/spread.ts): the gate runs speculatively on an idle machine while perf measures here.
  const gateTask = champ && !fixMode ? postGate({ sd: cfg.stateDir, cfg, trial, me: d.box ?? "local", input: { focus: input.focus, box: input.box, spread: input.spread }, task: { champPkg: champ.pkg ?? pkg, trialPkg: pkg, env, vars: { label: trial, src, hash: hash.slice(0, 10) } } }) : undefined;
  // A fix may be as much slower as this machine cannot resolve: the calibrated floor per metric, at least the configured one.
  const fixMargin = (k: string) => Math.max(cfg.noiseFloorPct, floors[k] ?? 0);
  let warm: WarmPair | undefined;
  if (perfCmd) {
    const perfTimeout = stageTimeoutMs(cfg, "perf");
    const runPerf = async (target: string, envExtra: Record<string, string> = {}): Promise<PerfResult> => {
      const r = await runTemplate(perfCmd, { pkg: target }, perfTimeout, envExtra);
      const j = lastJson(r.stdout);
      if (r.code !== 0 || !j) return { ok: false, detail: `perf produced no metrics: ${tailText(r.stderr || r.stdout, 300)}`, full: r.stdout + r.stderr };
      return { ok: true, metrics: Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")) as Record<string, number> };
    };
    // Warm A/B: both servers up for the stage; each run measures its arm's server (lib/warm.ts).
    let perfFailArm: "champ" | "trial" | undefined;
    let noPrimary = false;
    let warmNote = "";
    const md = {
      cfg,
      probe,
      sleep,
      runPerf: (target: string, arm: "champ" | "trial", pair?: number) => runPerf(target, { ...(warm ? { LOOM_PERF_URL: warm.urls[arm] } : {}), ...seedEnv(pair) }),
      beforeRun: cpuQuiet,
      onRun: onRun(),
    };
    measuring("perf");
    if (!(await stage("perf", async () => {
      if (!champ) {
        const cool = await waitCool(probe, { maxC: cfg.thermal.maxStartC, timeoutS: cfg.thermal.timeoutS }, sleep);
        if (!cool.ok) return { ok: false, detail: `GPU stayed at ${cool.tempC}C after ${cool.waitedS}s; not measuring on a hot start` };
        const r = await runPerf(pkg);
        if (!r.ok) return r;
        baselineMetrics = r.metrics;
        return { ok: true };
      }
      const champPkg = champ.pkg ?? pkg;
      if (warmEnabledForPerf(cfg, input.focus, perfCmd)) {
        const o = await openWarmPair({
          serveCmd: (arm) => `${fillTemplate(perfCmd, { ...vars, pkg: arm === "champ" ? champPkg : pkg })} --serve`,
          cwd: cfg.workspace,
          env: cmdEnv,
          memAvailable: async () => {
            await probe.refresh?.();
            return probe.memAvailableBytes();
          },
          headroomGiB: cfg.memory.headroomGiB,
        });
        if (o.ok) warm = o.pair;
        warmNote = o.ok ? `warm: both servers resident${o.pair.tookGiB !== undefined ? ` (${o.pair.tookGiB.toFixed(1)} GiB each)` : ""}` : `measured cold: ${o.detail}`;
      }
      // The same tree measured again against the same champion: its earlier pairs count, and fresh looks are added.
      const earlier = poolableRow(ledger, hash, champ.label, { box: d.box, sdk: d.conditions?.().sdk });
      if (earlier && !rounds.length) {
        rounds = earlier.rounds!.map((r) => ({ champ: r.c, trial: r.t, tempChamp: r.tc, tempTrial: r.tt, at: r.at }));
        const pooledNote = `pooled ${rounds.length} pairs from ${earlier.label}, the same source measured against ${champ.label}`;
        warmNote = [warmNote, pooledNote].filter(Boolean).join("; ");
        holder.notes.push(pooledNote);
      }
      // At most measure.perfMaxPairs pairs of its own (pooled pairs come on top): an exact change still undecided there
      // with a positive estimate is parked on the stack instead of measured further (perf ran up to 72 min with extendTo).
      const pooled = earlier ? earlier.rounds!.length : 0;
      const capped = cfg.measure.looks.filter((n) => n <= cfg.measure.perfMaxPairs);
      const looks = (d.rounds ? [d.rounds] : capped.length ? capped : [cfg.measure.perfMaxPairs]).map((n) => n + pooled);
      const extendTo = Math.min(cfg.measure.extendTo, cfg.measure.perfMaxPairs + pooled);
      // An exact, kernel-local change with a calibrated proxy: decided on the changed kernels' device time, with end-to-end
      // tok/s as a non-inferiority guard (lib/kernelproxy.ts).
      const pk = proxyKernels(cfg, input, champPkg, pkg);
      const pFloor = pk ? proxyFloor(floors, pk) : undefined;
      if (pk && pFloor === undefined) warmNote = [warmNote, `measured end to end: the kernel proxy for ${pk.join(", ")} is not calibrated (try.mjs WORKSPACE --calibrate --proxy ${pk.join(",")})`].filter(Boolean).join("; ");
      if (pk && pFloor !== undefined && !earlier) {
        const scenario = cfg.profile.scenarios.decode ?? "dec";
        const proxyMd = { ...md, runPerf: async (target: string) => { const r = await runTemplate(cfg.commands.profile!, { pkg: target, scenario }); return r.code === 0 ? proxyMetrics(r.stdout, pk) : { ok: false as const, detail: `profile failed: ${tailText(r.stderr || r.stdout, 300)}` }; } };
        const cfgP = { ...cfg, measure: { ...cfg.measure, primary: ["kernel_ms"], ignore: [] } };
        let pr: Round[] = [];
        let dp: Decided | undefined;
        for (let li = 0; li < looks.length; li++) {
          const more = await runRounds(proxyMd, champPkg, pkg, looks[li] - pr.length, pr.length);
          if (!more.ok) return ((perfFailArm = more.arm), more);
          pr = [...pr, ...more.rounds];
          dp = decide(pr, cfgP, li === looks.length - 1 ? 0.95 : 0.99, { kernel_ms: pFloor });
          if (dp.verdict !== "inconclusive") break;
        }
        // The guard: end to end must not be worse (non-inferiority at this machine's floor, as for a fix).
        const e2e = await runRounds(md, champPkg, pkg, cfg.measure.kernelProxy.e2ePairs, 0);
        if (!e2e.ok) return ((perfFailArm = e2e.arm), e2e);
        rounds = e2e.rounds;
        const de = decide(rounds, cfg, 0.95, floors);
        const guard = fixSpeed(de, cfg, fixMargin);
        const pc = dp!.comparisons.kernel_ms;
        const verdict = dp!.verdict === "worse" || guard.verdict === "slower" ? "worse" : dp!.verdict === "better" && guard.verdict === "ok" ? "better" : dp!.verdict === "noise" ? "noise" : "inconclusive";
        decided = { ...de, verdict, comparisons: { ...de.comparisons, kernel_ms: pc }, reason: `kernel time (${pk.join(" + ")}) ${dp!.reason}; end to end ${guard.verdict === "ok" ? "not worse" : guard.verdict}: ${guard.reason}` };
        return { ok: true, detail: `${pr.length} proxy pairs on ${pk.join(", ")} (floor ${pFloor.toFixed(2)}%), ${rounds.length} end-to-end pairs as a guard${warmNote ? `; ${warmNote}` : ""}`, full: JSON.stringify({ proxyRounds: pr, rounds }) };
      }
      const replaced: Array<{ index: number; round: Round }> = [];
      for (let li = 0; li < looks.length; li++) {
        const need = looks[li] - rounds.length;
        if (need > 0) {
          const more = await runRounds(md, champPkg, pkg, need, rounds.length);
          if (!more.ok) return ((perfFailArm = more.arm), more);
          rounds = [...rounds, ...more.rounds];
        }
        // A transient slow run in one arm: measure that round again once, in the same order, rather than let it
        // widen the interval (or tip the verdict).
        for (const i of outlierRounds(rounds, cfg)) {
          if (replaced.length >= cfg.measure.maxRemeasure || replaced.some((x) => x.index === i)) continue;
          const again = await runRounds(md, champPkg, pkg, 1, i);
          if (!again.ok) return ((perfFailArm = again.arm), again);
          replaced.push({ index: i, round: rounds[i] });
          rounds = rounds.map((r, j) => (j === i ? again.rounds[0] : r));
        }
        const last = li === looks.length - 1;
        decided = decide(rounds, cfg, last ? 0.95 : 0.99, floors);
        if (decided.noPrimary) return ((noPrimary = true), { ok: false, detail: decided.reason });
        // Fast-track: a clear win stops at an interim look (99% at 3 pairs, 95% from 6; lib/fasttrack.ts).
        if (!last && !fixMode && cfg.fastTrack?.enabled) {
          const at = decide(rounds, cfg, lookConfidence(rounds.length), floors);
          if (clearWin(at, cfg, floors)) {
            decided = at;
            break;
          }
        }
        if (fixMode ? fixSpeed(decided, cfg, fixMargin).verdict !== "unsure" : decided.verdict !== "inconclusive") break;
      }
      decided = decided!;
      // Promising zone (Mehta & Pocock 2011): undecided at the last look, but the estimate favours the candidate and
      // its worst case is within one floor of zero. Measure up to measure.extendTo pairs and decide once more.
      let extended = 0;
      if (!fixMode && extendTo > rounds.length && decided.verdict !== "better" && decided.verdict !== "worse" && promising(decided, cfg, floors)) {
        const more = await runRounds(md, champPkg, pkg, extendTo - rounds.length, rounds.length);
        if (!more.ok) return ((perfFailArm = more.arm), more);
        extended = more.rounds.length;
        rounds = [...rounds, ...more.rounds];
        decided = decide(rounds, cfg, 0.95, floors);
      }
      const notes = [
        warmNote,
        cal && !!cal.warm !== !!warm ? `the noise floor was calibrated ${cal.warm ? "warm" : "cold"}; run an A/A (try.mjs WORKSPACE --calibrate) ${warm ? "with" : "without"} measure.warm` : "",
        extended ? `extended by ${extended} pairs: the estimate was promising but undecided` : "",
        decided.dropped ? `${decided.dropped} dropped for thermal drift` : "",
        replaced.length ? `${replaced.length} round(s) measured again after an outlier run (round ${replaced.map((x) => x.index + 1).join(", ")})` : "",
        rounds.every((r) => r.tempChamp === undefined) ? "no GPU temperature on this machine: cool starts and thermal checks are off" : "",
      ].filter(Boolean);
      return { ok: true, detail: `${decided.pairs} pairs${notes.length ? `; ${notes.join("; ")}` : ""}`, full: JSON.stringify({ rounds, replaced, warm: !!warm }) };
    }))) {
      await warm?.close();
      measuring(undefined);
      // The champion's own run failed, or the benchmark reports no primary metric: the measurement broke (or is not
      // configured for this focus), not the candidate.
      return finishFailed(noPrimary || perfFailArm === "champ" ? "unmeasured" : "failed");
    }
    measuring(undefined);
  }

  const comparisons = decided?.comparisons;
  measured = comparisons;
  const verdictNow = decided?.verdict;
  // A fix is judged on speed by non-inferiority, not by being better.
  const fixJudged = fixMode && decided ? fixSpeed(decided, cfg, fixMargin) : undefined;
  const fixOk = fixJudged?.verdict === "ok";
  // An explicitly exempt fix that is not shown to be as fast goes through the checks, then waits for the user.
  const exemptAsked = fixMode && !!input.perfExemptReason && !!fixJudged && !fixOk;
  const worse = verdictNow === "worse" && !fixOk;
  const better = verdictNow === "better" && !fixMode;

  // 6b. A suspiciously large win is re-measured before it is kept (AMD GEAK v4 + kernel-loop-tools abba-outliers):
  // reuses the warm server pair if already running (no cold-restart drift) and re-measures outlier rounds before deciding.
  const claimedGain = decided ? largestGainPct(decided, cfg) : 0;
  try {
    if (champ && better && perfCmd) {
      const prevBest = state.largestKeptGainPct ?? 0;
      const suspicious = claimedGain >= cfg.measure.confirm.ceilingPct || (prevBest > 0 && claimedGain > 2 * prevBest);
      if (suspicious) {
        measuring("confirm");
        const confirmed = await stage("confirm", async () => {
          const firstIndex = rounds.length % 2 === 0 ? rounds.length + 1 : rounds.length; // start trial-first
          const confirmTimeout = stageTimeoutMs(cfg, "confirm");
          const runConfirmArm = async (target: string, arm: "champ" | "trial", pair?: number): Promise<PerfResult> => {
            const extra = warm ? { url: warm.url(arm) } : {};
            const r = await runTemplate(perfCmd, { pkg: target, ...extra }, confirmTimeout, seedEnv(pair));
            const j = lastJson(r.stdout);
            if (r.code !== 0 || !j) return { ok: false, detail: `perf produced no metrics: ${tailText(r.stderr || r.stdout, 300)}` };
            return { ok: true, metrics: Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")) as Record<string, number> };
          };
          const cmd = { cfg, probe, sleep, beforeRun: cpuQuiet, runPerf: runConfirmArm };
          const again = await runRounds(cmd, champ.pkg ?? pkg, pkg, cfg.measure.confirm.rounds, firstIndex);
          if (!again.ok) return { ok: false, detail: again.detail };
          let cRounds = again.rounds;
          let replacedCount = 0;
          for (const i of outlierRounds(cRounds, cfg).slice(0, cfg.measure.maxRemeasure)) {
            const redo = await runRounds(cmd, champ.pkg ?? pkg, pkg, 1, firstIndex + i);
            if (!redo.ok) return { ok: false, detail: redo.detail };
            cRounds = cRounds.map((r, j) => (j === i ? redo.rounds[0] : r));
            replacedCount++;
          }
          const second = decide(cRounds, cfg, 0.95, floors);
          const chk = confirmCheck(decided!, second, cfg);
          if (!chk.ok) {
            return { ok: false, detail: `unconfirmed: first measured ${fmtPct(chk.gain1)}, the confirmation in the opposite order measured ${second.verdict === "better" ? fmtPct(chk.gain2) : second.verdict} (must agree within ±${chk.tolPp.toFixed(2)}pp / ${cfg.measure.confirm.agreePct}% of smaller or overlap 95% CI): likely a measurement artifact` };
          }
          rounds = [...rounds, ...cRounds];
          const extra = [warm ? "warm" : "", replacedCount ? `${replacedCount} outlier(s) re-measured` : ""].filter(Boolean).join(", ");
          return { ok: true, detail: `confirmed: ${fmtPct(chk.gain1)} then ${fmtPct(chk.gain2)}${extra ? ` (${extra})` : ""}` };
        });
        measuring(undefined);
        if (!confirmed) {
          await warm?.close();
          warm = undefined;
          return finishFailed("rejected");
        }
      }
    }
  } finally {
    await warm?.close();
    warm = undefined;
  }

  const guardSkips = async (champPkg: string | undefined, candPkg: string): Promise<Map<string, string>> => {
    const out = new Map<string, string>();
    if (!champPkg || !cfg.commands.profile?.includes("{scenario}")) return out;
    const scope = changedKernels(champPkg, candPkg);
    const ctxGateEligible = Boolean(input.exact && typeof input.minContextPos === "number" && input.minContextPos > 0);
    if ("notLocal" in scope && !ctxGateEligible) return out;
    const changed = "kernels" in scope ? new Set(scope.kernels) : undefined;
    for (const g of cfg.measure.guards) {
      const sc = guardScenario(g.command, g.profileScenario);
      if (!sc) continue;
      const canCtxSkip = ctxGateEligible && typeof g.maxContextPos === "number" && input.minContextPos! > g.maxContextPos;
      if (!changed && !canCtxSkip) continue;
      const exec = (p: string, key: string) => runTemplate(cfg.commands.profile! + (key.endsWith("-d0") ? " --depth 0" : ""), { pkg: p, scenario: key.replace(/-d0$/, "") });
      const prof = await profileRuns(path.join(cfg.stateDir, "profiles"), champPkg, sc, 1, exec).catch(() => undefined);
      if (!prof || prof.merged.dropped) continue; // an incomplete dispatch list never justifies a skip
      const ran = new Set(prof.merged.kernels.map((k) => k.name));
      if (changed && ![...changed].some((k) => ran.has(k))) {
        out.set(g.name, `none of the changed kernels (${[...changed].slice(0, 4).join(", ")}${changed.size > 4 ? ", ..." : ""}) run in its workload (${sc})`);
      } else if (canCtxSkip) {
        // Tightened Fix 3: NEVER trust self-declared minContextPos alone. Skip a short guard ONLY when every
        // kernel dispatched by the short workload has byte-identical compiled code objects & IR vs champion.
        const v = verifyDispatchedKernelsIdentical(champPkg, candPkg, ran);
        if (v.identical) {
          out.set(
            g.name,
            `context-gated (pos >= ${input.minContextPos} > guard max ${g.maxContextPos}): all ${v.checked} dispatched ${sc} kernel(s) byte-identical to champion (${v.codeObjVerified ? "compile-report code objects + IR" : "IR + transitive helpers"})`,
          );
        }
      }
    }
    return out;
  };

  // 6b'. Guard regimes: a win here must not be a loss elsewhere (long context, long prefill, concurrency). Each guard
  // must show the candidate is not worse than the champion by more than its margin; uncertain counts as not shown.
  let guardNote: string | undefined;
  // A guard with `when` runs only for the trials it is for. The held-out rung ("acceptance"): a *_acc that moved beyond
  // its floor (resolved, or its estimate past the floor), or a change to the drafter or sampler (paths or knobs).
  const accMoved = Object.entries(decided?.comparisons ?? {}).some(([k, c]) => k.endsWith("_acc") && (c.verdict === "better" || c.verdict === "worse" || Math.abs(c.deltaPct) > (floors[k] ?? cfg.noiseFloorPct)));
  const changedPaths = cfg.measure.guards.some((g) => g.acceptancePaths?.length) && champ0?.commit ? await git.changedBetween(champ0.commit, frozen.commit).catch(() => [] as string[]) : [];
  const knobsChanged = [...Object.keys(frozen.envDiff?.set ?? {}), ...(frozen.envDiff?.removed ?? [])];
  // Content-based selection for `when: "acceptance"` guards: an off-by-default hook in `acceptancePaths` (e.g. kit/draft/**)
  // with 0 drafter/sampler kernel/code-object/control changes does NOT spuriously pull in `heldout`.
  const drafterContent = champ?.pkg ? drafterProgramChanged(champ.pkg, pkg) : undefined;
  const drafterTouched = (g: GuardRegime) => {
    if (g.acceptanceKnobs && knobsChanged.some((k) => new RegExp(g.acceptanceKnobs!).test(k))) return true;
    if (drafterContent) return drafterContent.changed;
    return changedPaths.some((p) => (g.acceptancePaths ?? []).some((glob) => globToRegExp(glob).test(p)));
  };
  const forThis = (g: GuardRegime) => !g.when || (g.when === "nonExact" ? !input.exact : accMoved || drafterTouched(g));
  const allGuardsFull = [...focusGuards(d.cfg, input.focus, floors), ...cfg.measure.guards.filter(forThis)];
  const { run: allGuards, deferred: deferredGuards } = selectTrialGuards(cfg, allGuardsFull, input);
  if (champ && (better || fixOk) && allGuards.length) {
    measuring("guards");
    const guardTimeout = stageTimeoutMs(cfg, "guards");
    const runCommand = async (command: string, target: string, pair?: number, envExtra?: Record<string, string>) => {
      const r = await runTemplate(command, { pkg: target }, guardTimeout, { ...seedEnv(pair), ...(envExtra ?? {}) });
      const j = lastJson(r.stdout);
      if (r.code !== 0 || !j) return { ok: false as const, detail: `guard command produced no metrics: ${tailText(r.stderr || r.stdout, 300)}` };
      return { ok: true as const, metrics: Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")) as Record<string, number> };
    };
    const openGuardWarm = async (g: GuardRegime): Promise<WarmPair | undefined> => {
      const o = await openWarmPair({
        serveCmd: (arm) => `${fillTemplate(g.command, { ...vars, pkg: arm === "champ" ? (champ.pkg ?? pkg) : pkg })} --serve`,
        cwd: cfg.workspace,
        env: cmdEnv,
        memAvailable: async () => {
          const av = await probe.memAvailableBytes?.();
          return av === undefined ? undefined : av - (d.agentMemBytes ?? 0);
        },
        headroomGiB: cfg.memory.headroomGiB,
      });
      return o.ok ? o.pair : undefined;
    };
    let guardBrokeOnChampion = false;
    let failed: string | undefined;
    let guardResults: Array<{ name: string; verdict: string; metrics: Array<{ metric: string; gainPct: number; verdict: string }> }> = [];
    // A guard whose workload runs none of the kernels this change touches cannot move: skip it (lib/kernelscope.ts).
    // Tightened Fix 3 (inside guardSkips): context-gated exact changes only skip a short guard when every kernel
    // dispatched by that short guard is verified byte-identical (code objects + IR) to the champion.
    // Verdict-preserving dedupe: skip a guard whose exact metrics already resolved OK in perf at >= g.pairs.
    const skips = await guardSkips(champ.pkg, pkg);
    for (const g of allGuards) {
      if (skips.has(g.name)) continue;
      const why = redundantGuardSkip(g, decided, cfg);
      if (why) skips.set(g.name, why);
    }
    const guardCfg = { ...cfg, measure: { ...cfg.measure, guards: allGuards.filter((g) => !skips.has(g.name)).map((g) => effectiveGuardForTrial(g, Boolean(input.fix))) } };
    await stage("guards", async () => {
      const gmd = { cfg, probe, sleep, beforeRun: cpuQuiet, runPerf: async () => ({ ok: false as const, detail: "unused" }), runCommand, openWarm: openGuardWarm, onRun: onRun() };
      const costs = guardCosts(ledger.query({ kind: "variant" }));
      // trial.spread (lib/spread.ts): the most expensive guards may run on idle machines, each judged on their floors.
      const decisive = Object.entries(decided?.comparisons ?? {})
        .filter(([k, c]) => c.verdict === "better" && cfg.measure.primary.includes(k))
        .sort((a, b) => Math.abs(b[1].deltaPct) - Math.abs(a[1].deltaPct))[0]?.[0];
      const { results } = await runGuardsSpread(
        {
          sd: cfg.stateDir,
          cfg,
          trial,
          me: d.box ?? "local",
          input: { focus: input.focus, box: input.box, spread: input.spread },
          task: { champPkg: champ.pkg ?? pkg, trialPkg: pkg, env, vars: { label: trial, src, hash: hash.slice(0, 10) }, decisive, seeds: cfg.measure.varySeed === "nonExact" && !input.exact },
          calibrated: (m) => !!readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv), m === "local" ? undefined : m)),
          runLocal: (gs, stop) => runGuards(gmd, { ...guardCfg, measure: { ...guardCfg.measure, guards: gs } }, champ.pkg ?? pkg, pkg, floors, costs, stop),
          costs,
          sleep,
          onStall: (text) => emitEvent(cfg, "stalled", text, { trial }),
        },
        guardCfg.measure.guards,
      );
      guardResults = results;
      guardRuns = results.map((r) => ({ name: r.name, verdict: r.verdict, pairs: r.pairs, ...(r.seconds !== undefined ? { seconds: Math.round(r.seconds) } : {}) }));
      guardNote = [formatGuards(results, Object.fromEntries(allGuards.map((g) => [g.name, g.marginPct]))), ...[...skips].map(([n, why]) => `guard ${n}: SKIPPED: ${why}`)].filter(Boolean).join("\n");
      const bad = results.find((r) => r.verdict !== "ok");
      if (bad) failed = `guard ${bad.name} ${bad.verdict}: ${bad.detail}`;
      guardBrokeOnChampion = bad?.verdict === "error" && bad.failedArm !== "trial";
      return { ok: !bad, detail: failed ?? `${results.length} guard regime(s) not worse` };
    });
    measuring(undefined);
    if (failed?.includes(" error: ") && guardBrokeOnChampion) {
      // The guard could not run even for the champion (a broken command, a missing file): the change was not judged.
      cause = failed.replace(" error: ", " could not run: ").trim();
      return finishFailed("unmeasured");
    }
    if (failed?.includes(" error: ")) {
      // The champion ran this guard and the candidate did not: the candidate breaks in this regime.
      cause = `${failed.replace(" error: ", ": the candidate failed where the champion ran: ")}`;
      return finishFailed("failed");
    }
    if (failed) {
      // Fix (1): when a trial has a resolved primary win AND a guard regressed, classify as "rework" (K=3 rebuild budget,
      // NOT a closed door!) naming both the winning regime and the regressing guard regime.
      if (better && decided?.comparisons) {
        const combined: Record<string, MetricOutcome> = {};
        for (const [k, c] of Object.entries(decided.comparisons)) {
          combined[k] = { verdict: c.verdict, deltaPct: c.deltaPct };
        }
        const regGuardNames: string[] = [];
        for (const gr of guardResults) {
          if (gr.verdict === "regressed" || gr.verdict === "worse") regGuardNames.push(gr.name);
          for (const gm of gr.metrics ?? []) {
            if (gm.verdict === "regressed" || gm.verdict === "worse") {
              combined[`${gr.name}:${gm.metric}`] = { verdict: "worse", deltaPct: gm.gainPct };
            }
          }
        }
        const cls = classifyReworkOutcome(combined, { minWinPct: cfg.noiseFloorPct });
        if (cls.isRework && cls.bestWin && cls.worstRegression) {
          const winRegime = input.focus ? `focus=${input.focus}` : "primary";
          const regRegime = regGuardNames.length ? regGuardNames.join(", ") : cls.worstRegression.metric;
          const gainTxt = fmtGainPct(cls.bestWin.gainPct);
          const regTxt = fmtRegressedPct(cls.worstRegression.regressedPct);
          const suggestion = `Route/gate winning regime (${winRegime}: ${cls.bestWin.metric} ${gainTxt}) away from regressing guard regime (${regRegime}: ${cls.worstRegression.metric} ${regTxt}): e.g. context/shape threshold, per-preset or per-concurrency routing, or split winning part`;
          const rw = openRework(cfg.stateDir, {
            trial,
            title: input.lever,
            hotspot: input.kernels?.[0],
            mechanism: input.mechanism,
            gainMetric: cls.bestWin.metric,
            gainPct: cls.bestWin.gainPct,
            regressedMetric: cls.worstRegression.metric,
            regressedPct: cls.worstRegression.regressedPct,
            suggestion,
            falsifiedIf: `rebuilt variant loses ${cls.bestWin.metric} gain or still regresses ${regRegime} across K=3 attempts`,
          });
          cause = `${rw.id} (${failed}): won ${winRegime} (${cls.bestWin.metric} ${gainTxt}) while regressing ${regRegime} (${cls.worstRegression.metric} ${regTxt}). ${suggestion}`;
          return finishFailed("rework");
        }
      }
      cause = `${failed} (the change must not cost more than ${allGuards.find((g) => failed!.startsWith(`guard ${g.name} `))?.marginPct}% in a guard regime)`;
      return finishFailed("rejected");
    }
  }

  // 6c. Whatever judges this change must be what was approved: a candidate that could be kept is refused if any
  // protected file (golden references, gate scripts, the harness config) changed since it was blessed.
  if (!champ || better || fixOk || exemptAsked) {
    const integrity = verifyProtected(cfg.workspace, cfg.stateDir, cfg.protect);
    if (integrity.changed.length) {
      emit("decision", { what: "integrity", changed: integrity.changed });
      stages.push({ name: "integrity", ok: false, seconds: 0, detail: `protected files changed: ${integrity.changed.slice(0, 5).join(", ")}` });
      cause = `integrity: protected files changed since they were approved (${integrity.changed.slice(0, 5).join(", ")}${integrity.changed.length > 5 ? ", ..." : ""}). The change was not kept. If the user changed them on purpose, they re-approve with /loom-protect bless`;
      return finishFailed("rejected");
    }
  }

  // 7. Correctness gate: only for something that could become the champion. When measure.verifyOnPromotion.enabled is
  // on, normal speed keeps defer full gate & scenarios to the promotion batch (so superseded keeps never waste a gate).
  const deferGate = shouldDeferGate(cfg, input, !!champ);
  const wantsGate = (!champ || (better && !worse) || fixOk || exemptAsked) && !deferGate;
  // A crash (a non-zero exit without a verdict) may be the environment's fault, not the candidate's: the same command
  // on the champion, with the champion's source, tells (quality.gateControl). The champion passed it when it was kept,
  // so if it fails now the environment broke (t53/t60/t64: the box lacked the trial tree; t65: loom-kb missing on the
  // box) and nothing was learned about the change. Not in fix mode, where the champion is known to fail.
  let infra: string | undefined;
  const control = async (name: string, tpl: string, passes: (code: number, j: any) => boolean): Promise<string | undefined> => {
    if (!cfg.quality.gateControl || fixMode || !champ?.pkg || !champ.commit || !fs.existsSync(champ.pkg)) return undefined;
    const champSrc = path.join(cfg.stateDir, "trees", `${trial}-control`);
    try {
      await git.exportTo(champ.commit, champSrc);
      const c = await runTemplate(tpl, { pkg: champ.pkg, src: champSrc });
      if (passes(c.code, lastJson(c.stdout))) return undefined;
      return `the champion ${champ.label} fails this ${name} the same way (${tailText(c.stdout + c.stderr, 240)})`;
    } catch (e) {
      return `the ${name} could not even be set up for the champion ${champ.label}: ${(e as Error).message.slice(0, 200)}`;
    } finally {
      fs.rmSync(champSrc, { recursive: true, force: true });
    }
  };
  const infraStop = (name: string) => {
    emitEvent(cfg, "infra", `${trial} ${input.lever}: the ${name} crashed on the environment, not the change: ${infra!.slice(0, 400)}. Unmeasured: fix the environment and submit it again as is`, { trial, stage: name });
    return finishFailed("unmeasured");
  };
  if (cfg.commands.gate && wantsGate) {
    const gatePasses = (code: number, j: any) => code === 0 && (j?.verdict === undefined || String(j.verdict).toUpperCase() === "PASS");
    if (!(await stage("gate", async () => {
      const r: { code: number; stdout: string; stderr: string; machine?: string } = gateTask ? await awaitGate(cfg.stateDir, gateTask, () => runTemplate(cfg.commands.gate!), { sleep, onStall: (text) => emitEvent(cfg, "stalled", text, { trial }) }) : await runTemplate(cfg.commands.gate!);
      if (r.machine) holder.notes.push(`gate ran on ${r.machine} while perf measured here (trial.spread)`);
      const j = lastJson(r.stdout);
      const ok = gatePasses(r.code, j);
      gateResult = ok ? "pass" : "fail";
      if (!ok && j?.verdict === undefined) infra = await control("gate", cfg.commands.gate!, gatePasses);
      // The gate's own verdict and reason first, the output's tail (without the box's ssh banner) after.
      const said = j?.verdict !== undefined ? `gate ${j.verdict}${j.reason ? `: ${String(j.reason).slice(0, 200)}` : ""}\n` : "";
      const detail = ok ? undefined : `${said}${tailText(stripBoxNoise(r.stdout + r.stderr), 400)}${infra ? ` [infrastructure: ${infra}]` : ""}`;
      return { ok, detail, full: r.stdout + r.stderr };
    }))) return infra ? infraStop("gate") : finishFailed("rejected");
  }
  // 7b. Serving scenarios (concurrency at staggered arrivals, cancellation): never reused from an earlier pass,
  // because whether they break depends on scheduling, which a package hash does not capture.
  if (cfg.commands.scenarios && wantsGate) {
    const scenariosPass = (code: number, j: any) => code === 0 && String(j?.verdict ?? "").toUpperCase() === "PASS";
    if (!(await stage("scenarios", async () => {
      const r = await runTemplate(cfg.commands.scenarios!);
      const j = lastJson(r.stdout);
      const ok = scenariosPass(r.code, j);
      if (!ok) gateResult = "fail";
      if (!ok && j?.verdict === undefined) infra = await control("scenarios", cfg.commands.scenarios!, scenariosPass);
      const why = Array.isArray(j?.failures) && j.failures.length ? j.failures.slice(0, 3).join("; ") : tailText(r.stdout + r.stderr, 400);
      return { ok, detail: ok ? undefined : `${why}${infra ? ` [infrastructure: ${infra}]` : ""}`, full: r.stdout + r.stderr };
    }))) return infra ? infraStop("scenarios") : finishFailed("rejected");
  }

  // Per-kernel feedback: profile the candidate in the scenario its focus targets (before the decision, whose cleanup
  // removes a rejected candidate's package); the champion's profile of that scenario comes from the cache.
  let profileNote: string | undefined;
  // Only where it informs a decision: a trial that could be kept, a mechanism check that reads the profile, or a request
  // (each profile costs 15-73 s, and most trials are noise).
  const profileProbe = (p: { probe: string }) => p.probe === "dispatches" || p.probe.startsWith("family:") || p.probe.startsWith("kernel:");
  const wantProfile = cfg.profile.when === "always" || better || fixOk || !champ || !!input.profile || !!input.dispatched?.length || !!input.predict?.some(profileProbe);
  if (cfg.commands.profile && wantProfile) {
    // A profile command without {scenario} always profiles its own default (decode).
    const scenario = cfg.commands.profile.includes("{scenario}") ? (cfg.profile.scenarios[input.focus ?? "default"] ?? cfg.profile.scenarios.default ?? "dec") : "dec";
    const cacheDir = path.join(cfg.stateDir, "profiles");
    // Timeline mode (profile.timeline): the measured requests' HAL timeline, cached apart from statistics runs; its
    // verdicts (step, clocks, per hot kernel) ride on the result the worker gets.
    const key = cfg.profile.timeline ? `${scenario}-timeline` : scenario;
    const exec = (p: string, sc: string) => runTemplate(cfg.commands.profile! + timelineFlags(cfg, cacheDir, p, sc), { pkg: p, scenario: sc.replace(/-timeline$/, "") });
    measuring("profile");
    await stage("profile", async () => {
      const t = await profileRuns(cacheDir, pkg, key, cfg.profile.reps, exec);
      if (!t) return { ok: true, detail: "no dispatch statistics in the profile output" };
      const c = champ?.pkg && champ.pkg !== pkg ? await profileRuns(cacheDir, champ.pkg, key, cfg.profile.reps, exec) : undefined;
      const tp = t.merged;
      profileTop = tp.kernels.slice(0, cfg.profile.top).map((k) => ({ name: k.name, sharePct: Math.round((k.totalMs / tp.totalMs) * 1000) / 10, msPerToken: cfg.profile.tokens ? Math.round((k.totalMs / cfg.profile.tokens) * 1000) / 1000 : undefined }));
      const roofline = cfg.profile.roofline ? readRoofline(cfg.profile.roofline) : undefined;
      const families = loadFamilies(cfg.profile.families, cfg.workspace);
      const opts = { families, roofline, familyKinds: cfg.profile.familyKinds };
      const a = analyzeProfile(tp, t.meta, opts);
      profileOverheadPct = a.overheadPct !== undefined ? Math.round(a.overheadPct * 10) / 10 : undefined;
      profileFamilies = a.families.slice(0, 12).map((f) => ({ name: f.name, sharePct: Math.round(f.sharePct * 10) / 10, ...(f.bwPct !== undefined ? { bwPct: Math.round(f.bwPct) } : {}), kernels: f.kernels }));
      const ca = c ? analyzeProfile(c.merged, c.meta, opts) : undefined;
      candSide = { analysis: a, kernels: tp.kernels };
      if (c && ca) champSide = { analysis: ca, kernels: c.merged.kernels };
      profileNote = `${formatAnalysis(a, ca, 6)}\n${diagnose(tp, c?.merged, { tokens: scenario === "dec" ? cfg.profile.tokens : undefined, roofline: scenario === "dec" ? roofline : undefined, top: cfg.profile.top })}`;
      const tline = cfg.profile.timeline ? parseTimeline(t.texts.at(-1) ?? "") : undefined;
      if (tline) profileNote += `\n${formatTimeline({ ...tline, trace: undefined }, scenario.startsWith("pf") ? undefined : t.meta?.steps, { kernelMs: a.busyMs })}`;
      if (c) {
        sideEffectNote = sideEffects(kernelShifts(tp, c.merged, { minPct: cfg.profile.shiftPct, minStepPct: cfg.profile.shiftStepPct, cvPct: { ...(c.merged.cvPct ?? {}), ...Object.fromEntries(Object.entries(tp.cvPct ?? {}).map(([k, v]) => [k, Math.max(v, c.merged.cvPct?.[k] ?? 0)])) } }), input.kernels);
        if (sideEffectNote) profileNote += `\n${sideEffectNote}`;
      }
      return { ok: true, full: t.texts.join("\n\n") };
    });
    measuring(undefined);
  }

  await cleanup();
  const trialMetrics = champ ? meanMetrics(decided ? rounds : [], "trial") : baselineMetrics;
  // Did it engage, and did it stay exact? Opens the verdict, before the throughput numbers.
  if (champ && rounds.length) {
    const champSameAsCand = champ.pkg === pkg;
    const mech = judgeMechanism({ predict: input.predict, dispatched: input.dispatched, rounds, comparisons: decided?.comparisons, cand: candSide, champ: champSameAsCand ? candSide : champSide, shiftPct: cfg.profile.shiftPct });
    mechanismLines = mech.lines;
    mechanismExact = mech.exact;
  }
  const opening = (summary: string) => {
    if (!mechanismLines?.length) return summary;
    const [head, ...rest] = summary.split("\n");
    return [head, ...mechanismLines.map((l) => `  ${l}`), ...rest].join("\n");
  };
  const conditions = { ...(d.conditions?.() ?? {}), hash, ...(d.box ? { box: d.box } : {}) };

  // 8. Decide.
  let auditNote: string | undefined;
  let status: Status;
  let verdict: string;
  // Another runner may have kept a champion while this one measured: a win over the old champion is not a win over the
  // new one, and keeping it would drop the new champion's change. Refuse it unless it already has that change.
  const nowChamp = readState(cfg.stateDir).champion;
  // A measured positive estimate under the floor, for an exact change that stayed exact and is not itself a stack.
  const primaryKeys = cfg.measure.primary.length ? cfg.measure.primary : Object.keys(decided?.comparisons ?? {});
  const best = Object.entries(decided?.comparisons ?? {})
    .filter(([k]) => primaryKeys.includes(k))
    .map(([k, c]) => ({ metric: k, pct: higherIsBetter(k) ? c.deltaPct : -c.deltaPct, lo: c.ciLowPct, hi: c.ciHighPct, verdict: c.verdict }))
    .sort((a, b) => b.pct - a.pct)[0];
  const stackable =
    champ && !better && !fixMode && input.exact && !input.stack?.length && !worse && mechanismExact !== false && best && best.pct > 0 && (verdictNow === "noise" || verdictNow === "inconclusive") ? best : undefined;
  const superseded = champ && nowChamp && nowChamp.label !== champ.label && (better || fixOk) ? await staleness(git, ledger, frozen, nowChamp) : undefined;
  let userGate: ReturnType<typeof needsUserMatch>;
  if (superseded) {
    status = "rejected";
    verdict = `superseded: measured better than ${champ!.label}${decided ? ` (${Object.entries(decided.comparisons).filter(([, c]) => c.verdict === "better").map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`).join(", ")})` : ""}, but ${nowChamp!.label} was kept while it ran. Re-apply it on top of ${nowChamp!.label} and submit again`;
  } else if (!champ) {
    status = "baseline";
    verdict = "baseline (first measurement becomes the champion)";
  } else if (input.exact && mechanismExact === false && (better || fixOk)) {
    // Declared exact (a stack trial always is), but acceptance moved: it is not bit-identical, whatever its speed.
    status = "rejected";
    verdict = `not bit-identical, so not kept: ${mechanismLines?.find((l) => l.startsWith("not bit-identical"))?.replace(/^not bit-identical: /, "") ?? "acceptance moved"}${input.stack?.length ? `; the stack of ${input.stack.join(", ")} changes the output` : ""}`;
  } else if (better && (userGate = needsUserMatch(cfg.quality.needsUser, { candPkg: pkg, champPkg: champ?.pkg, env, champEnv: champ ? championEnv(ledger, champ) : undefined, text: [input.lever, input.hypothesis, input.mechanism, input.summary].filter(Boolean).join(" ") }))) {
    // A change the user decides (quality.needsUser): measured, held with its numbers, never kept automatically; a rule
    // with until "numericGate" holds it for the strict numeric gate instead (lib/approval.ts decideHeldByGate).
    status = "awaiting";
    verdict = gateHold(cfg, userGate.rule)
      ? `held for the strict numeric gate: ${userGate.rule.name} (${userGate.why}): kept if the gate passes, rejected with its report if not`
      : `awaiting the user: ${userGate.rule.name} (${userGate.why}): ${userGate.rule.reason}`;
  } else if (better) {
    status = "kept";
    verdict = "better";
  } else if (fixOk) {
    status = "kept";
    verdict = `fix: the champion ${champ.label} failed (${champBroken!.slice(0, 200)}); this passes, ${fixJudged!.reason}`;
  } else if (exemptAsked) {
    status = "awaiting";
    verdict = `awaiting approval: perf-exempt fix: the champion ${champ.label} failed (${champBroken!.slice(0, 200)}); this passes, but ${fixJudged!.reason}; reason: ${input.perfExemptReason}`;
  } else if (fixMode) {
    status = "rejected";
    verdict = `fix not kept: ${fixJudged?.reason ?? "no speed comparison"}`;
  } else if (stackable) {
    // Exact, and better on its point estimate but under the floor: parked, not thrown away (lib/stack.ts).
    status = "stacked";
    verdict = `stack: no metric resolved a win (best ${stackable.metric} ${fmtPct(stackable.pct)} [${fmtPct(stackable.lo)}, ${fmtPct(stackable.hi)}]; ${decided?.reason ?? "no comparison"}); parked on the stack`;
  } else if (verdictNow === "inconclusive") {
    status = "inconclusive";
    verdict = "inconclusive";
  } else {
    status = "rejected";
    verdict = worse ? "worse" : "noise";
  }
  const fast = status === "kept" ? clearWin(decided, cfg, floors) : undefined;
  // Attribution check (never a refusal): outside work named in the trial's text or new comments without credits.
  {
    const comments = champ0?.commit ? (await git.addedLines(champ0.commit, frozen.commit).catch(() => [] as string[])).filter((l) => /^\s*(#|\/\/|\*|"""|''')/.test(l)) : [];
    const own = mergeCredits(input.lead ? leadStates(cfg.stateDir).get(input.lead)?.lead.credits : undefined, input.credits);
    const hint = creditHint([input.lever, input.hypothesis ?? "", input.mechanism ?? "", input.summary ?? "", ...comments], own);
    if (hint) holder.notes.push(hint);
  }
  const row: LedgerEntry = ledger.append({ kind: "variant", label: trial, env, ...(frozen.envDiff ? { envDiff: frozen.envDiff } : {}), conditions, metrics: trialMetrics, stages, verdict, ...(fast ? { fastTrack: fast } : {}), ...(input.summary ? { summary: input.summary } : {}), ...(status === "kept" && decided?.trade ? { trade: decided.trade } : {}), ...(await cardFields()) });
  // A superseded measured win is re-measured on the new champion at once (trial.supersededRequeue, lib/supersede.ts).
  if (superseded && better && nowChamp) {
    const note = await requeueSuperseded({ cfg, git, ledger, trial, input, frozen, champ: nowChamp, now }).catch((e: Error) => `not re-queued: ${e.message.slice(0, 200)}`);
    if (note) holder.notes.push(`superseded win: ${note}`);
  }
  // The stack (lib/stack.ts): park a stackable result; a stack trial records whether it won.
  let stackNote: string | undefined;
  if (status === "stacked" && stackable && champ?.commit) {
    const draft = { trial, lever: input.lever, commit: frozen.commit, base: { label: champ.label, commit: champ.commit }, env, ...(frozen.envDiff ? { envDiff: frozen.envDiff } : {}), ...(input.focus ? { focus: input.focus } : {}), ideas: ideaIds(input), estimatePct: stackable.pct, metric: stackable.metric, from: "measured" as const };
    const rel = cfg.stack.dedupe !== false ? await stackRelation(git, ledger, cfg.stateDir, draft) : { kind: "new" as const, ids: [] };
    if (rel.kind === "combination") stackNote = `not parked: it already contains ${rel.ids.join(", ")} (a stack by hand), which stay parked; ${formatStack(cfg)}`;
    else if (rel.kind === "contained") stackNote = `not parked: ${rel.ids.join(", ")} on the stack already contains this change; ${formatStack(cfg)}`;
    else {
      const e = park(cfg.stateDir, draft);
      if (rel.kind === "supersedes") unpark(cfg.stateDir, rel.ids, `superseded by ${e.id} (${trial}), which contains it`);
      const q = await maybeQueueStack({ cfg, git, ledger });
      const sup = rel.kind === "supersedes" ? `, superseding ${rel.ids.join(", ")}` : "";
      stackNote = q ? `parked as ${e.id}${sup}; the stack is now worth a trial: ${q.trial} measures ${q.ids.join(", ")} together` : `parked as ${e.id}${sup}; ${formatStack(cfg)}`;
    }
  }
  if (input.stack?.length && champ) {
    recordStackResult(cfg.stateDir, input.stack, trial, status === "kept", champ.label);
    if (status !== "kept") stackNote = `the stack did not win against ${champ.label}: its ${input.stack.length} members stay parked (not retried one by one), and this set is not tried again against ${champ.label}`;
  }

  if (status === "kept" || status === "baseline") {
    const commit = await git.adopt(frozen.commit, frozen.head, `champion ${trial}: ${input.lever}${decided?.trade ? ` (trade: ${decided.trade.losses.map((l) => `${l.metric} -${l.pct.toFixed(2)}%`).join(", ")} for ${decided.trade.gains[0].metric} +${decided.trade.gains[0].pct.toFixed(2)}%)` : ""}${creditsTrailer(cfg.stateDir, input.lead, input.credits)}`).catch(() => undefined);
    updateState(cfg.stateDir, (s: HarnessState) => {
      s.champion = { label: trial, hash, commit, env, pkg, pkgHash, metrics: trialMetrics, ts: new Date(now()).toISOString(), ...(d.box ? { measuredOn: d.box } : {}), ...(fast ? { fastTrack: fast } : {}) };
      if (status === "baseline") {
        s.baseline = { label: trial, pkg, metrics: trialMetrics };
        if (cfg.measure.verifyOnPromotion?.enabled) {
          s.promotion = { confirmed: s.champion, provisional: [], lastVerifiedAt: new Date(now()).toISOString() };
        }
      }
      if (status === "kept" && cfg.measure.verifyOnPromotion?.enabled) {
        if (deferGate) {
          const prevConfirmed = s.promotion?.confirmed ?? champ;
          const keepRec: ProvisionalKeep = {
            trial,
            commit: commit ?? frozen.commit,
            pkg,
            pkgHash,
            lever: input.lever,
            keptAt: new Date(now()).toISOString(),
            env,
            ...(frozen.envDiff ? { envDiff: frozen.envDiff } : {}),
            metrics: trialMetrics,
          };
          s.promotion = { confirmed: prevConfirmed, provisional: [...(s.promotion?.provisional ?? []), keepRec], lastVerifiedAt: s.promotion?.lastVerifiedAt };
        } else {
          s.promotion = { confirmed: s.champion, provisional: [], lastVerifiedAt: new Date(now()).toISOString() };
        }
      }
      if (status === "kept" && !fixMode) {
        s.largestKeptGainPct = Math.max(s.largestKeptGainPct ?? 0, claimedGain);
        s.keepsSinceAudit = (s.keepsSinceAudit ?? 0) + 1;
        s.claimed = { ...(s.claimed ?? {}) };
        for (const [k, c] of Object.entries(decided?.comparisons ?? {})) {
          if (c.verdict !== "better") continue;
          const gain = higherIsBetter(k) ? c.deltaPct : -c.deltaPct;
          s.claimed[k] = (s.claimed[k] ?? 1) * (1 + gain / 100);
        }
      }
      clearMine(s);
    });
    // The new champion passed the current gate in this trial: that is its champion check (lib/championcheck.ts).
    if (gateResult === "pass") recordChampionPass(cfg, trial);
    // A champion must be publishable: knobs taken from the environment are registered and the package rebuilt clean.
    if (dirty.length) {
      const gains = Object.entries(decided?.comparisons ?? {}).filter(([, c]) => c.verdict === "better").map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`).join(", ");
      const evidence = `trial ${trial} (${input.lever}) kept ${new Date(now()).toISOString().slice(0, 16)} UTC vs ${champ?.label ?? "none"}${gains ? `: ${gains}` : ""}; ledger ${cfg.ledgerPath} row ${row.id}`;
      const c = cfg.quality.cleanChoices.enabled
        ? await stage("publishable", async () => {
            // A box runner builds here, under the CPU lock like its trial builds (a local measurement must not see it).
            const build = async (tpl: string, extra: Record<string, string>) => {
              const unlock = d.box ? await cpuLock(cfg.stateDir, `${d.box} ${trial} clean rebuild`, () => !readState(cfg.stateDir).measuring, sleep) : undefined;
              try {
                return await runTemplate(tpl, extra);
              } finally {
                unlock?.();
              }
            };
            const r = await makeClean({ cfg, git, run, runTemplate: build }, trial, frozen.commit, hash, env, pkg, evidence).catch((e: Error) => ({ ok: false as const, why: `could not run: ${e.message.slice(0, 300)}` }));
            if (!r.ok) return { ok: false, detail: r.why };
            updateState(cfg.stateDir, (s: HarnessState) => {
              if (s.champion?.label === trial) s.champion = { ...s.champion, pkg: r.pkg, pkgHash: hashDir(r.pkg) };
              if (s.baseline?.label === trial) s.baseline = { ...s.baseline, pkg: r.pkg };
            });
            ledger.append({ kind: "note", noteKind: "decision", source: "harness", text: `champion ${trial}: ${dirty.join(", ")} registered in the knowledge base (${JSON.stringify(r.set)}) and the package rebuilt clean: ${path.basename(pkg)} -> ${path.basename(r.pkg)} (model.json and every program byte-identical)`, evidence: trial });
            return { ok: true, detail: `registered ${dirty.join(", ")}; package rebuilt clean as ${path.basename(r.pkg)}` };
          })
        : false;
      if (!c) emitEvent(cfg, "unpublishable", `champion ${trial} ${input.lever}: its package took ${dirty.join(", ")} from the environment (generator.dirty_choices), which the publish tools refuse. ${cfg.quality.cleanChoices.enabled ? `Making it clean failed: ${stages.at(-1)?.detail ?? ""}` : "Register the knobs in loom-kb (or enable quality.cleanChoices) and rebuild the package"}`, { trial, dirty });
    }
    releaseCpu?.();
    ledger.append({ kind: "lever", source: "harness", lever: input.lever, outcome: "kept", reason: fixMode ? verdict : decided?.reason || verdict, evidence: `${trial} ${row.id}` });
    // For watchers: what was kept, and whether the hottest kernel changed (a cue for new research).
    const prevTop = champ ? ledger.query({ kind: "variant" }).filter((r) => r.label === champ.label && r.profileTop?.length).at(-1)?.profileTop?.[0]?.name : undefined;
    const gains = Object.entries(decided?.comparisons ?? {}).map(([k, c]) => `${k} ${fmtPct(c.deltaPct)}`).join(", ") + (decided?.trade ? ` [${decided.reason}]` : "");
    // CREDITS.md: the harness's section (kept trials with credits) is merged in on each champion change.
    if (status === "kept") {
      try {
        writeCreditsFile(cfg.workspace, ledger);
      } catch (e) {
        holder.notes.push(`CREDITS.md not updated: ${(e as Error).message.slice(0, 120)}`);
      }
    }
    if (fast) emitEvent(cfg, "fast-track", `${trial} ${input.lever}: clear win, ${fast.metric} lower bound ${fmtPct(fast.lowPct)} >= ${fast.thresholdPct.toFixed(2)}% after ${fast.pairs} pairs; its dev release starts without waiting for minHours`, { trial, metric: fast.metric });
    emitEvent(cfg, status === "baseline" ? "baseline" : fixOk ? "fix" : "kept", `${trial} ${input.lever}${status === "baseline" ? "" : fixOk ? ": kept as a fix" : `: ${gains}`}`, { trial, lever: input.lever, top: profileTop?.[0]?.name, prevTop });
    // Verify-once-per-promotion batch (Item 1): when enough provisional keeps accumulate or maxHours passes, run the
    // full verification suite ONCE on the tip and bisect only on failure.
    if (status === "kept" && deferGate) {
      const promoState = readState(cfg.stateDir).promotion;
      const due = promotionBatchDue(cfg, promoState, now());
      if (due.due && promoState?.provisional?.length) {
        const verifyKeep = async (k: ProvisionalKeep): Promise<{ ok: boolean; detail?: string }> => {
          const kSrc = path.join(cfg.stateDir, "trees", `promo-${k.trial}`);
          try {
            await git.exportTo(k.commit, kSrc);
            const kPkg = k.pkg ?? pkg;
            if (cfg.commands.gate) {
              const r = await runTemplate(cfg.commands.gate, { pkg: kPkg, src: kSrc, label: k.trial });
              const j = lastJson(r.stdout);
              const ok = r.code === 0 && (j?.verdict === undefined || String(j.verdict).toUpperCase() === "PASS");
              if (!ok) return { ok: false, detail: `gate failed on ${k.trial}: ${tailText(stripBoxNoise(r.stdout + r.stderr), 300).trim()}` };
            }
            if (cfg.commands.scenarios) {
              const r = await runTemplate(cfg.commands.scenarios, { pkg: kPkg, src: kSrc, label: k.trial });
              const j = lastJson(r.stdout);
              const ok = r.code === 0 && (j?.verdict === undefined || String(j.verdict).toUpperCase() === "PASS");
              if (!ok) return { ok: false, detail: `scenarios failed on ${k.trial}: ${tailText(stripBoxNoise(r.stdout + r.stderr), 300).trim()}` };
            }
            if (cfg.quality.determinism?.enabled && cfg.commands.determinism) {
              const dr = await runDeterminismSuite({ cfg, run, pkg: kPkg, src: kSrc, label: k.trial, env: k.env, now });
              if (!dr.ok) return { ok: false, detail: `${dr.summary} on ${k.trial}` };
            }
            return { ok: true };
          } finally {
            fs.rmSync(kSrc, { recursive: true, force: true });
          }
        };
        const bisect = await bisectProvisionalBatch(promoState.confirmed, promoState.provisional, verifyKeep);
        if (bisect.ok) {
          updateState(cfg.stateDir, (s: HarnessState) => {
            s.promotion = { confirmed: s.champion, provisional: [], lastVerifiedAt: new Date(now()).toISOString() };
          });
          recordChampionPass(cfg, trial);
          holder.notes.push(`promotion batch verified (${due.reason}; ${bisect.checks} check): ${trial} is now confirmed`);
          emitEvent(cfg, "promotion-verified", `promotion batch verified on ${trial} (${promoState.provisional.map((p) => p.trial).join(", ")})`, { trial });
        } else if (bisect.culprit) {
          const bad = bisect.culprit.keep;
          recordTrialClosedDoor(cfg, {
            trial: bad.trial,
            lever: bad.lever,
            knobs: bad.envDiff?.set,
            outcome: "rejected",
            cause: `promotion-bisect: ${bisect.culprit.detail ?? "failed promotion gate"}`,
          });
          updateState(cfg.stateDir, (s: HarnessState) => {
            if (bisect.promoted) {
              const p = bisect.promoted as any;
              s.champion = "label" in p
                ? p
                : { label: p.trial, hash: p.pkgHash ?? "", commit: p.commit, env: p.env, pkg: p.pkg, pkgHash: p.pkgHash, metrics: p.metrics ?? {}, ts: p.keptAt };
            }
            s.promotion = { confirmed: s.champion, provisional: [], lastVerifiedAt: new Date(now()).toISOString() };
          });
          const msg = `promotion batch FAILED (${bisect.checks} bisect checks): demoted culprit ${bad.trial} (${bisect.culprit.detail ?? "gate failed"}), rolled back ${bisect.rolledBack.map((x) => x.trial).join(", ") || "none"}, confirmed champion is now ${readState(cfg.stateDir).champion?.label ?? "none"}`;
          holder.notes.push(msg);
          emitEvent(cfg, "promotion-demoted", msg, { trial: bad.trial });
        }
      } else if (promoState?.provisional?.length) {
        holder.notes.push(`provisional keep (${promoState.provisional.length}/${cfg.measure.verifyOnPromotion?.batchKeeps ?? 3} before promotion verification${deferredGuards.length ? `; deferred guards: ${deferredGuards.map((g) => g.name).join(", ")}` : ""})`);
      }
    }

    // Every few kept changes: does the claimed progress hold up against the frozen baseline?
    const after = readState(cfg.stateDir);
    if (status === "kept" && cfg.commands.perf && cfg.measure.audit.everyKeeps > 0 && (after.keepsSinceAudit ?? 0) >= cfg.measure.audit.everyKeeps) {
      measuring("audit");
      const runPerfAudit = async (target: string): Promise<PerfResult> => {
        const r = await runTemplate(cfg.commands.perf!, { pkg: target });
        const j = lastJson(r.stdout);
        if (r.code !== 0 || !j) return { ok: false, detail: `perf produced no metrics: ${tailText(r.stderr || r.stdout, 300)}` };
        return { ok: true, metrics: Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "number")) as Record<string, number> };
      };
      let auditText = "";
      await stage("audit", async () => {
        const a = await runAudit({ cfg, probe, sleep, runPerf: runPerfAudit }, cfg, after);
        auditText = a.text;
        return { ok: true, detail: a.text };
      });
      measuring(undefined);
      updateState(cfg.stateDir, clearMine);
      ledger.append({ kind: "task", label: "audit", source: "harness", text: auditText, evidence: trial });
      updateState(cfg.stateDir, (s) => {
        s.keepsSinceAudit = 0;
      });
      auditNote = auditText;
    }
    gc(new Set([path.basename(pkg), ...(readState(cfg.stateDir).baseline?.pkg ? [path.basename(readState(cfg.stateDir).baseline!.pkg!)] : [])]));
  } else if (status === "awaiting") {
    // Never kept automatically: the measured deltas and the reason go to the user, who approves or declines.
    cause = verdict;
    const deltas = Object.entries(decided?.comparisons ?? {}).map(([k, c]) => `${k} ${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}]`).join(", ");
    updateState(cfg.stateDir, (s) => {
      s.pendingApproval = { ...(s.pendingApproval ?? {}), [trial]: { ...(userGate ? { kind: gateHold(cfg, userGate.rule) ? ("numeric-gate" as const) : ("needs-user" as const) } : {}), trial, lever: input.lever, reason: userGate ? `${userGate.rule.name}: ${userGate.rule.reason}` : input.perfExemptReason!, deltas, base: champ!.label, commit: frozen.commit, ...(frozen.head ? { frozenHead: frozen.head } : {}), hash, pkg, pkgHash, metrics: trialMetrics, ...(d.box ? { measuredOn: d.box } : {}), at: new Date(now()).toISOString() } };
      clearMine(s);
    });
    releaseCpu?.();
    if (userGate && gateHold(cfg, userGate.rule)) {
      const started = await (d.startNumericGate ?? startNumericGate)(cfg, trial).then(() => "the gate run started (job numgate-" + trial + ")", (e: Error) => `the gate run did not start: ${e.message.slice(0, 200)} (start it: node scripts/numeric-gate.mjs ${cfg.workspace} --trial ${trial})`);
      emitEvent(cfg, "result", `${trial} ${input.lever}: measured better than ${champ!.label} (${deltas}); held for the strict numeric gate (${userGate.rule.name}, ${userGate.why}): kept if it passes, rejected with the gate report if not; ${started}`, { trial, status: "awaiting" });
    } else emitEvent(cfg, "question", userGate ? `${trial} ${input.lever}: measured better than ${champ!.label} (${deltas}) but needs the user: ${userGate.rule.name} (${userGate.why}): ${userGate.rule.reason}. Approve with loom-pi approve ${trial}, or loom-pi decline ${trial}; the champion stays ${champ!.label}.` : `${trial} ${input.lever}: a correctness fix that passes the checks but is slower than ${champ!.label} (${deltas}); perf exemption asked: ${input.perfExemptReason}. Approve with loom-pi approve ${trial}, or loom-pi decline ${trial}`, { trial, approval: true, deltas, reason: input.perfExemptReason });
  } else {
    cause = fixMode ? verdict : `${verdict}: ${decided?.reason ?? ""}`;
    ledger.append({ kind: "lever", source: "harness", lever: input.lever, outcome: status === "inconclusive" || status === "stacked" ? "inconclusive" : "rejected", reason: cause, evidence: `${trial} ${row.id}` });
    if (status === "rejected") {
      recordTrialClosedDoor(cfg, {
        trial,
        lever: input.lever,
        knobs: frozen.envDiff?.set,
        kernels: input.kernels,
        newKernels: input.dispatched,
        outcome: verdict === "worse" ? "worse" : verdict === "noise" ? "noise" : "rejected",
        cause,
        comparisons: decided?.comparisons,
        focus: input.focus,
        mechanism: input.mechanism,
      });
    }
    gc(new Set([...(champ?.pkg ? [path.basename(champ.pkg)] : []), ...(state.baseline?.pkg ? [path.basename(state.baseline.pkg)] : [])]));
    updateState(cfg.stateDir, clearMine);
    releaseCpu?.();
  }
  fs.rmSync(src, { recursive: true, force: true });
  emit("decision", { what: status, why: verdict, metrics: trialMetrics, pairs: decided?.pairs, dropped: decided?.dropped });
  const priorNote = cfg.closedDoors.enabled
    ? formatPriorAttempts(
        findPriorAttempts(cfg, {
          lever: input.lever,
          knobs: frozen.envDiff?.set,
          kernels: input.kernels,
          newKernels: input.dispatched,
          text: `${input.lever} ${input.hypothesis ?? ""} ${input.mechanism ?? ""}`,
          excludeTrial: trial,
          excludeWorkspace: path.basename(cfg.workspace),
        }),
      )
    : "";
  const summaryCause = status === "rejected" || status === "inconclusive" || status === "stacked" || status === "awaiting" ? cause : undefined;
  const fixNote = fixOk ? `kept as a fix: ${verdict.slice(5)}` : undefined;
  if (auditNote || profileNote || guardNote || fixNote || kernelNote || stackNote || priorNote) {
    const base = formatReport({ status, trial, stages, comparisons, cause: summaryCause }, input, champ?.label);
    const extra = [stackNote ? `stack: ${stackNote}` : "", fixNote ?? "", kernelNote ?? "", guardNote ?? "", profileNote ? `profile:\n${profileNote}` : "", auditNote ?? "", priorNote].filter(Boolean).join("\n");
    return { status, trial, stages, comparisons, cause: summaryCause, summary: opening(`${base}\n${extra}`) };
  }
  return { status, trial, stages, comparisons, cause: summaryCause, summary: opening(formatReport({ status, trial, stages, comparisons, cause }, input, champ?.label)) };
}

/** Undecided but promising: some primary metric's estimate favours the candidate, with its worst case within one floor of zero. */
export function promising(dec: Decided, cfg: LoomConfig, floors: Record<string, number>): boolean {
  const primary = cfg.measure.primary.length ? new Set(cfg.measure.primary) : undefined;
  return Object.entries(dec.comparisons).some(([k, c]) => {
    if (primary && !primary.has(k)) return false;
    const up = higherIsBetter(k);
    const gain = up ? c.deltaPct : -c.deltaPct;
    const worst = up ? c.ciLowPct : -c.ciHighPct;
    return gain > 0 && Number.isFinite(worst) && worst > -Math.max(cfg.noiseFloorPct, floors[k] ?? 0);
  });
}

/**
 * Is a fix no slower than the champion? Non-inferiority on every deciding metric: "ok" when the worst end of each
 * interval is within `marginPct`, "slower" when even the best end is beyond it, else "unsure" (measure more).
 */
export function fixSpeed(dec: Decided, cfg: LoomConfig, margin: number | ((metric: string) => number)): { verdict: "ok" | "slower" | "unsure"; reason: string } {
  const m = (k: string) => (typeof margin === "number" ? margin : margin(k));
  const primary = cfg.measure.primary.length ? new Set(cfg.measure.primary) : undefined;
  const entries = Object.entries(dec.comparisons).filter(([k]) => !primary || primary.has(k));
  if (dec.pairs < 3 || !entries.length) return { verdict: "unsure", reason: dec.reason };
  const oriented = entries.map(([k, c]) => {
    const up = higherIsBetter(k);
    return { k, c, worst: up ? c.ciLowPct : -c.ciHighPct, best: up ? c.ciHighPct : -c.ciLowPct };
  });
  const show = (o: (typeof oriented)[number]) => `${o.k} ${fmtPct(o.c.deltaPct)} [${fmtPct(o.c.ciLowPct)}, ${fmtPct(o.c.ciHighPct)}]`;
  const fmtM = (k: string) => `${Number(m(k).toFixed(2))}%`;
  const slower = oriented.find((o) => o.best < -m(o.k));
  if (slower) return { verdict: "slower", reason: `${show(slower)}: slower than the champion by more than ${fmtM(slower.k)}` };
  const unsure = oriented.find((o) => o.worst < -m(o.k));
  if (unsure) return { verdict: "unsure", reason: `${show(unsure)}: cannot show it is within ${fmtM(unsure.k)} of the champion with ${dec.pairs} pairs` };
  return { verdict: "ok", reason: `no slower than the champion beyond its noise floor (${oriented.map((o) => `${show(o)} vs ${fmtM(o.k)}`).slice(0, 2).join("; ")})` };
}

/** Rounds as stored in the ledger: the primary metrics only, rounded, with temperatures and start time. */
function compactRounds(rounds: Round[], cfg: LoomConfig): NonNullable<LedgerEntry["rounds"]> {
  const keep = (m: Record<string, number>) => {
    const keys = cfg.measure.primary?.length ? cfg.measure.primary : Object.keys(m);
    return Object.fromEntries(keys.filter((k) => k in m).map((k) => [k, Math.round(m[k] * 100) / 100]));
  };
  return rounds.map((r) => ({ c: keep(r.champ), t: keep(r.trial), tc: r.tempChamp, tt: r.tempTrial, at: r.at }));
}

/** Content hash of a package directory (relative paths and bytes), or undefined if it cannot be read. */
export function hashDir(dir: string): string | undefined {
  try {
    const h = crypto.createHash("sha256");
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) {
          h.update(path.relative(dir, p).split(path.sep).join("/"));
          h.update("\0");
          h.update(fs.readFileSync(p));
        }
      }
    };
    walk(dir);
    return h.digest("hex");
  } catch {
    return undefined;
  }
}

function gcPackages(root: string, keep: Set<string>): void {
  try {
    for (const name of fs.readdirSync(root)) if (!keep.has(name)) fs.rmSync(path.join(root, name), { recursive: true, force: true });
  } catch {
    // nothing to collect
  }
}

export function formatReport(r: Pick<TryReport, "status" | "trial" | "stages" | "comparisons" | "cause">, input: TryInput, champion?: string): string {
  const lines = [`${r.trial} ${input.lever}: ${r.status.toUpperCase()}${champion ? ` (vs champion ${champion})` : ""}`];
  lines.push(`stages: ${r.stages.map((s) => `${s.name}${s.ok ? "" : " FAIL"} ${s.seconds.toFixed(0)}s`).join(" > ")}`);
  for (const [k, c] of Object.entries(r.comparisons ?? {})) {
    lines.push(`  ${k}: ${c.base.toFixed(2)} -> ${c.cand.toFixed(2)} (${fmtPct(c.deltaPct)} [${fmtPct(c.ciLowPct)}, ${fmtPct(c.ciHighPct)}], ${c.verdict}, n=${c.pairs})`);
  }
  if (r.cause) lines.push(`cause: ${r.cause}`);
  if (r.status === "kept") lines.push("kept: committed as the new champion.");
  if (r.status === "awaiting") lines.push(`not kept yet: the user decides with loom-pi approve ${r.trial} or loom-pi decline ${r.trial}; the champion is unchanged meanwhile.`);
  if (r.status === "baseline") lines.push("baseline recorded as the champion.");
  if (r.status === "stacked") lines.push("stacked: champion unchanged; this exact change is parked on the stack and will be measured together with others once their estimates add up. Keep working.");
  if (r.status === "rejected") lines.push(`rejected: champion unchanged; your working tree is untouched (what was measured is refs/loom-distro/trials/${r.trial}). Edit further and loom_try again, or loom_revert.`);
  if (r.status === "inconclusive") lines.push("inconclusive: the measurements cannot separate this change from noise (it was not kept, and not shown to be worse). Larger effects are resolvable; or try a bigger change, or raise measure.rounds.");
  return lines.join("\n");
}

export { comparable };
