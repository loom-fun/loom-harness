/**
 * AMD DevLab Dispatch backend primitives (Phase 1).
 *
 * Pure, fail-closed builders, security guards, verdict mappers, shared-pool concurrency accounting,
 * and ownership-gated mandatory cleanup planners. Zero network or GPU side effects in this module.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DevlabConfig } from "./config.ts";

export const HF_TOKEN_ASSERT_CMD = 'test -z "${HF_TOKEN:-}"';
export const DEFAULT_FORBIDDEN_CANDIDATE_REPOS = [
  "loom-fun/unsloth-Inkling-2-Mini-loom",
];

export interface DevlabCandidate {
  /** Trial label (e.g. "t270"). */
  trial: string;
  /** Candidate HF repo (must be personal candidate repo, never real dev/main repo). */
  candidateRepo: string;
  /** Candidate branch in candidateRepo (must start with "exp-"). */
  candidateBranch: string;
  /** Pinned commit SHA on candidateBranch. */
  candidateSha: string;
  /** Candidate programs_sha256 for ledger provenance. */
  programsSha256: string;
  /** Optional baseline override (e.g. previous dev champion in candidateRepo). */
  baselineRepo?: string;
  baselineRevision?: string;
  /** Whether to include full qualification gates job alongside paired ABBA job. */
  includeGates?: boolean;
  /** Optional det16k check when prefill/far-attention kernels changed. */
  includeDet16k?: boolean;
}

export type DevlabPriority = "critical" | "perf" | "exploratory";
export const DEVLAB_PRIORITY_RANK: Record<DevlabPriority, number> = { critical: 3, perf: 2, exploratory: 1 };

export interface DevlabQueueSample {
  jobName: string;
  priority: DevlabPriority;
  dispatchedAt: string;
  startedAt?: string;
  completedAt?: string;
  jobName?: string;
  workflow?: string;
  priority?: DevlabPriority;
  dispatchedAt?: string;
  startedAt?: string;
  completedAt?: string;
  waitMin?: number;
  runMin?: number;
  timeOfDayUtc?: number; // 0..23
  timeOfDayPt?: number;  // 0..23 America/Los_Angeles
  queueDepthSeen?: number;
}

const PT_PARTS_FMT = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/Los_Angeles",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
  timeZoneName: "shortOffset",
});

function ptClockParts(ts: string | number): {
  year: string; month: string; day: string; hour: number; minute: number; tzOffset: string;
} {
  const ms = typeof ts === "number" ? ts : Date.parse(ts);
  const safeMs = Number.isFinite(ms) ? ms : 0;
  const parts = Object.fromEntries(PT_PARTS_FMT.formatToParts(new Date(safeMs)).map((p) => [p.type, p.value]));
  const hour = Number.parseInt(parts.hour || "0", 10) % 24;
  const minute = Number.parseInt(parts.minute || "0", 10);
  const mOff = String(parts.timeZoneName || "GMT-8").match(/GMT([+-]\d{1,2})(?::?(\d{2}))?/);
  const offH = mOff ? Number.parseInt(mOff[1], 10) : -8;
  const tzOffset = `${offH >= 0 ? "+" : "-"}${String(Math.abs(offH)).padStart(2, "0")}:${mOff?.[2] ?? "00"}`;
  return { year: parts.year, month: parts.month, day: parts.day, hour, minute, tzOffset };
}

/** Return 0..23 Pacific Time hour for an ISO string or epoch ms. */
export function ptHourOf(ts: string | number): number {
  return ptClockParts(ts).hour;
}

/** Afternoon rush window for deferrable bulk jobs: [12:00, 17:00) PT. */
export function isAfternoonRushPt(ts: string | number): boolean {
  const h = ptHourOf(ts);
  return h >= 12 && h < 17;
}

/** Cap window in PT (user override 2026-12-02 19:10 PT): overnight 18:00-07:00, morning 07:00-12:00, rush 12:00-18:00. */
export function devlabCapWindowPt(ts: string | number): "overnight" | "morning" | "rush" {
  const h = ptClockParts(ts).hour;
  if (h >= 12 && h < 18) return "rush";
  if (h >= 7 && h < 12) return "morning";
  return "overnight";
}

/** Same-day 17:30 PT ISO timestamp used to defer afternoon-rush bulk jobs. */
export function nextOffPeakPtIso(ts: string | number): string {
  const p = ptClockParts(ts);
  return new Date(`${p.year}-${p.month}-${p.day}T17:30:00${p.tzOffset}`).toISOString();
}

/**
 * Compute active time-windowed DevLab caps (user override 19:10 PT):
 *  - Overnight (18:00-07:00 PT): maxRunning 18, maxQueued 22
 *  - Morning   (07:00-12:00 PT): maxRunning 8,  maxQueued 10
 *  - Rush      (12:00-18:00 PT): maxRunning 3,  maxQueued 4
 *  - Pool safety ceiling: running cap NEVER exceeds `poolSize - 2` (~22 devices -> 2 always stay free).
 *  - Courtesy back-off: when other people's strix jobs are queued (`foreignStrixQueued > 0`),
 *    back off BOTH running & queued caps by their count (`max(1, cap - foreignStrixQueued)`) so they start first.
 */
export function effectiveDevlabCaps(
  cfg: Pick<DevlabConfig, "poolSize" | "overnightCaps" | "morningCaps" | "rushCaps">,
  nowMs: number,
  foreignStrixQueued = 0,
): {
  window: "overnight" | "morning" | "rush";
  maxRunningJobs: number;
  maxQueuedJobs: number;
  poolCeiling: number;
  courtesyBackoff: number;
} {
  const win = devlabCapWindowPt(nowMs);
  const base = win === "overnight"
    ? (cfg.overnightCaps ?? { maxRunningJobs: 8, maxQueuedJobs: 12 })
    : win === "morning"
      ? (cfg.morningCaps ?? { maxRunningJobs: 6, maxQueuedJobs: 8 })
      : (cfg.rushCaps ?? { maxRunningJobs: 3, maxQueuedJobs: 4 });
  const poolSize = cfg.poolSize ?? 9;
  const poolCeiling = poolSize >= 10 ? Math.max(1, poolSize - 2) : Math.max(1, poolSize - 1);
  const courtesyBackoff = Math.max(0, Math.floor(foreignStrixQueued));
  const maxRunningJobs = Math.max(1, Math.min(base.maxRunningJobs, poolCeiling) - courtesyBackoff);
  const maxQueuedJobs = Math.max(1, base.maxQueuedJobs - courtesyBackoff);
  return {
    window: win,
    maxRunningJobs,
    maxQueuedJobs,
    poolCeiling,
    courtesyBackoff,
  };
}

export interface DevlabRunRecord {
  batchId: string;
  workspace: string;
  prNumber: number;
  prBranch: string;
  runId?: number;
  author: string;
  priority?: DevlabPriority;
  jobKind?: "timing-free" | "timed-ab" | "mixed";
  status: "queued" | "in_progress" | "FALLBACK_RACING" | "completed" | "cleaned" | "QUEUE_TIMEOUT" | "DEVLAB_POOL_DOWN" | "cancelled";
  fallbackStartedAt?: string;
  fallbackTarget?: "local" | "rig3" | "wait_local_slot";
  jobCount: number;
  /** Exact job counts reported by GitHub Actions /runs/<id>/jobs (running requires non-empty runner_name!). */
  liveRunningJobs?: number;
  liveQueuedJobs?: number;
  trials: Array<{
    trial: string;
    candidateRepo: string;
    candidateBranch: string;
    verdict?: "kept" | "rejected" | "INFRA_ERROR";
    ingestedAt?: string;
  }>;
  createdAt: string;
  startedAt?: string;
  runnerName?: string;
  queueSamples?: DevlabQueueSample[];
  ingestedAt?: string;
  cleanedAt?: string;
}

export interface DevlabPrInfo {
  number: number;
  authorLogin: string;
  headRefName: string;
  state: string; // OPEN | CLOSED | MERGED
  allJobsCompleted: boolean;
}

export interface DevlabAbMetric {
  metric: string;
  baseline: number;
  candidate: number;
  deltaPct: number;
  ciLowPct?: number;
  ciHighPct?: number;
}

export interface DevlabAbArtifact {
  runner?: string;
  degradedRunner?: boolean;
  degradedReason?: string;
  oldVsCardDriftPct?: number;
  textmatchFunPass?: boolean;
  textmatchStagingPass?: boolean;
  metrics: Record<string, DevlabAbMetric>;
}

export interface DevlabGateArtifact {
  pass: boolean;
  gates?: Record<string, { pass: boolean; detail?: string }>;
  determinismPass?: boolean;
  pairsPass?: boolean;
  infraError?: boolean;
  infraReason?: string;
}

export interface DevlabVerdict {
  verdict: "kept" | "rejected" | "INFRA_ERROR";
  reasons: string[];
  primaryMetric?: string;
  primaryDeltaPct?: number;
  primaryCiLowPct?: number;
  runner?: string;
}

/**
 * Fail-closed static check: refuse any DevLab experiment workflow YAML that still passes
 * HF_TOKEN or HUGGING_FACE_HUB_TOKEN in env/secrets (pilot §1 security rule).
 */
export function assertWorkflowNoHfToken(workflowYaml: string): void {
  const lines = workflowYaml.split("\n");
  const hits: string[] = [];
  const forbidden = /\b(HF_TOKEN|HUGGING_FACE_HUB_TOKEN)\b|secrets\.HF_TOKEN\b/;
  lines.forEach((line, idx) => {
    const trimmed = line.trim();
    if (trimmed.startsWith("#")) return;
    // Allow step names (`- name: assert no HF_TOKEN`) and explicit runtime unset assertions (`test -z "${HF_TOKEN:-}"`)
    if (/^-\s+name:\s/.test(trimmed)) return;
    if (/test\s+-z\s+["']?\$\{?(?:HF_TOKEN|HUGGING_FACE_HUB_TOKEN)/.test(trimmed)) return;
    if (forbidden.test(line)) {
      hits.push(`line ${idx + 1}: ${trimmed.slice(0, 100)}`);
    }
  });
  if (hits.length > 0) {
    throw new Error(`devlab workflow must not expose HF_TOKEN (found: ${hits.join("; ")})`);
  }
}

/**
 * Fail-closed static check before pushing a DevLab PR: verify `.github/workflows/devlab-experiment.yml`
 * sets `EXP: <path>` to a file that actually exists in `repoRoot`, parses as valid JSON, and defines
 * >= 1 job with non-empty `variants` and `steps`.
 */
export function assertWorkflowExpExists(workflowYaml: string, repoRoot: string): { expPath: string; jobs: number } {
  const mExpr = workflowYaml.match(/^\s*EXP:\s*\$\{\{[^}]*\|\|\s*['"]([^'"]+)['"]\s*\}\}/m);
  const mPlain = workflowYaml.match(/^\s*EXP:\s*["']?([^"'\s#$]+)["']?\s*(?:#.*)?$/m);
  const relPath = mExpr?.[1] ?? mPlain?.[1];
  if (!relPath) {
    throw new Error("devlab workflow missing `EXP: <path>` env entry");
  }
  const fullPath = path.resolve(repoRoot, relPath);
  if (!fs.existsSync(fullPath)) {
    throw new Error(`devlab workflow EXP=${relPath} does not exist in PR tree (${fullPath})`);
  }
  let parsed: any;
  try {
    parsed = JSON.parse(fs.readFileSync(fullPath, "utf-8"));
  } catch (e: any) {
    throw new Error(`devlab workflow EXP=${relPath} is not valid JSON: ${e?.message ?? e}`);
  }
  if (!Array.isArray(parsed?.jobs) || parsed.jobs.length === 0) {
    throw new Error(`devlab workflow EXP=${relPath} has no jobs[]`);
  }
  for (const j of parsed.jobs) {
    const hasVariants = Array.isArray(j?.variants) ? j.variants.length > 0 : (j?.variants && Object.keys(j.variants).length > 0);
    if (!hasVariants || !Array.isArray(j?.steps) || j.steps.length === 0) {
      throw new Error(`devlab workflow EXP=${relPath} job ${j?.name ?? "?"} missing non-empty variants or steps`);
    }
    const hasGatesStep = j.steps.some((s: unknown) => typeof s === "string" && s.startsWith("gates:"));
    const llamaRef = String(j?.llamacpp ?? parsed?.llamacpp ?? "").trim();
    if (hasGatesStep && (!llamaRef || llamaRef === "-")) {
      throw new Error(`devlab workflow EXP=${relPath} job ${j?.name ?? "?"} runs gates: without a pinned llamacpp reference (e.g. "b1394")`);
    }
  }
  return { expPath: relPath, jobs: parsed.jobs.length };
}

/** Validate that a candidate target is a safe personal scratch branch, never the real HF repo or main/dev. */
export function assertSafeCandidateTarget(
  candidateRepo: string,
  branch: string,
  baselineRepo?: string,
): void {
  if (!candidateRepo || !/^[\w.-]+\/[\w.-]+$/.test(candidateRepo)) {
    throw new Error(`invalid candidateRepo: ${candidateRepo!}`);
  }
  const forbidden = new Set(DEFAULT_FORBIDDEN_CANDIDATE_REPOS);
  if (baselineRepo) forbidden.add(baselineRepo);
  if (forbidden.has(candidateRepo)) {
    throw new Error(`refusing to push candidate to real/baseline repo ${candidateRepo}`);
  }
  if (!branch.startsWith("exp-") || branch === "main" || branch === "dev") {
    throw new Error(`candidate branch must start with "exp-" (got ${branch!})`);
  }
}

/**
 * Build a DevLab experiment JSON spec compatible with `.github/scripts/devlab_experiment.sh` &
 * `.github/scripts/devlab_perf.sh` (pilot #1805 / #1811).
 *
 * Enforces:
 * - maxJobsPerPr cap (default <= 3);
 * - step-0 `test -z "${HF_TOKEN:-}"` assertion on every matrix job;
 * - explicit `sdk` pin on both `fun` (champion) and `staging` (candidate) sides;
 * - paired same-runner ABBA inside a single job for all timed comparisons;
 * - safe candidate repo + `exp-` branch validation.
 */
export function buildDevlabExperimentSpec(
  cfg: DevlabConfig,
  workspace: string,
  batchId: string,
  candidates: DevlabCandidate[],
): {
  kind: "experiment";
  batch_id: string;
  workspace: string;
  hf_token_guard: string;
  jobs: any[];
} {
  if (!candidates.length) throw new Error("buildDevlabExperimentSpec: candidates must be non-empty");
  if (!cfg.sdk) throw new Error("devlab.sdk must be explicitly pinned (e.g. '0.3.0') to prevent SDK skew");

  const jobs: any[] = [];
  for (const c of candidates) {
    assertSafeCandidateTarget(c.candidateRepo, c.candidateBranch, cfg.baselineRepo);
    const baseRepo = c.baselineRepo || cfg.baselineRepo;
    const baseRev = c.baselineRevision || cfg.baselineRevision || "main";
    if (!baseRepo) throw new Error(`devlab baselineRepo missing for ${c.trial}`);

    const commonMeta = {
      sdk: cfg.sdk,
      carried: true,
      llamacpp: cfg.llamacpp,
      ...(cfg.llamaSpec ? { llama_spec: cfg.llamaSpec } : {}),
      pre_check: HF_TOKEN_ASSERT_CMD,
      trial: c.trial,
      programs_sha256: c.programsSha256,
    };

    // 1. Paired same-runner ABBA perf + textmatch job (fun = champion, staging = candidate)
    jobs.push({
      name: `sab-${workspace}-${c.trial}-ab`,
      kind: "strix_ab",
      ...commonMeta,
      variants: {
        fun: {
          card: baseRepo,
          revision: baseRev,
          sdk: cfg.sdk,
        },
        staging: {
          card: c.candidateRepo,
          revision: c.candidateSha || c.candidateBranch,
          sdk: cfg.sdk,
        },
      },
      steps: [
        "perf:abba:short:3",
        "perf:abba:long:3",
        "c4:abba:undrafted:2",
        "textmatch:fun",
        "textmatch:staging",
      ],
    });

    // 2. Timing-free qualification gates job (in single mode or when explicitly requested)
    if (c.includeGates ?? cfg.funnel === "single") {
      const gateSteps = [
        "func:staging",
        "gates:staging:full",
        "determinism:staging:4:5",
        "determinism:staging:8:3",
        "pairs:staging:3",
      ];
      if (c.includeDet16k) gateSteps.push("det16k:staging:4");
      jobs.push({
        name: `sab-${workspace}-${c.trial}-gates`,
        kind: "strix_gates",
        ...commonMeta,
        variants: {
          staging: {
            card: c.candidateRepo,
            revision: c.candidateSha || c.candidateBranch,
            sdk: cfg.sdk,
          },
        },
        steps: gateSteps,
      });
    }
  }

  if (jobs.length > cfg.maxJobsPerPr) {
    throw new Error(
      `DevLab batch has ${jobs.length} matrix jobs, exceeding devlab.maxJobsPerPr=${cfg.maxJobsPerPr}`,
    );
  }

  return {
    kind: "experiment",
    batch_id: batchId,
    workspace,
    hf_token_guard: HF_TOKEN_ASSERT_CMD,
    jobs,
  };
}

/**
 * Shared-pool concurrency gate: separates active running runners (`maxRunningJobs`, default 4) from
 * queued positions (`maxQueuedJobs`, default 6) across all harness DevLab runs.
 */
export function canDispatchDevlab(
  runs: DevlabRunRecord[],
  wantJobs: number,
  maxRunningJobs: number,
  maxQueuedJobs = 6,
): {
  allowed: boolean;
  runningJobs: number;
  queuedJobs: number;
  activeJobs: number;
  availableRunningSlots: number;
  availableQueueSlots: number;
  reason?: string;
} {
  let runningJobs = 0;
  let queuedJobs = 0;
  for (const r of runs) {
    if (["completed", "cleaned", "cancelled", "QUEUE_TIMEOUT", "DEVLAB_POOL_DOWN"].includes(r.status)) continue;
    // Prefer exact GitHub per-job counts (in_progress with runner_name vs queued) over coarse workflow-level jobCount!
    if (typeof r.liveRunningJobs === "number" || typeof r.liveQueuedJobs === "number") {
      runningJobs += Math.max(0, r.liveRunningJobs ?? 0);
      queuedJobs += Math.max(0, r.liveQueuedJobs ?? 0);
    } else if (r.status === "in_progress") {
      runningJobs += Math.max(0, r.jobCount);
    } else if (r.status === "queued" || r.status === "FALLBACK_RACING") {
      queuedJobs += Math.max(0, r.jobCount);
    }
  }
  const activeJobs = runningJobs + queuedJobs;
  const availableRunningSlots = Math.max(0, maxRunningJobs - runningJobs);
  const availableQueueSlots = Math.max(0, maxQueuedJobs - queuedJobs);
  if (wantJobs <= 0) {
    return { allowed: false, runningJobs, queuedJobs, activeJobs, availableRunningSlots, availableQueueSlots, reason: "wantJobs must be > 0" };
  }
  if (runningJobs >= maxRunningJobs && queuedJobs + wantJobs > maxQueuedJobs) {
    return {
      allowed: false, runningJobs, queuedJobs, activeJobs, availableRunningSlots, availableQueueSlots,
      reason: `shared DevLab pool cap reached: running=${runningJobs}/${maxRunningJobs}, queued=${queuedJobs}+${wantJobs} > maxQueuedJobs=${maxQueuedJobs}`,
    };
  }
  if (queuedJobs + wantJobs > maxQueuedJobs) {
    return {
      allowed: false, runningJobs, queuedJobs, activeJobs, availableRunningSlots, availableQueueSlots,
      reason: `queued DevLab cap reached: ${queuedJobs} queued + ${wantJobs} requested > maxQueuedJobs=${maxQueuedJobs}`,
    };
  }
  return { allowed: true, runningJobs, queuedJobs, activeJobs, availableRunningSlots, availableQueueSlots };
}

/** Pick-up deadline in milliseconds by priority (data-calibrated from 61 Strix jobs: critical=45m ~p50, perf=130m p75, exploratory=null). */
export function pickupDeadlineMs(cfg: Pick<DevlabConfig, "pickupDeadlineMin">, priority: DevlabPriority): number | null {
  const map = cfg.pickupDeadlineMin;
  const mins = map && priority in map
    ? map[priority]
    : (priority === "critical" ? 45 : priority === "perf" ? 130 : null);
  return mins === null || mins === undefined || mins <= 0 ? null : mins * 60_000;
}

/**
 * Evaluate a still-queued DevLab run for dead-pool (`DEVLAB_POOL_DOWN`) or pick-up deadline.
 *
 * Queue-position preservation rule (2026-12-02, 61 real Strix jobs p50=46m/p75=130m/p90=179m):
 *  - Pick-up deadline STARTS the fallback and RACES (`action: "start_fallback_and_race"`), NEVER cancelling
 *    the still-queued DevLab job (cancelling throws away accrued queue position, and re-queueing in the same
 *    priority sends it to the back). Cancel DevLab ONLY once the fallback finishes first (`resolveCriticalPathRace`)
 *    or the job becomes pointless.
 *  - `DEVLAB_POOL_DOWN` (>30m queued with 0 repo strix jobs in_progress): start fallback at once & alert supervisor
 *    (still keeping DevLab cancel gated on confirmed completion/obsolescence, or dead-pool override).
 */
export function evaluateQueueHealth(
  runRec: DevlabRunRecord,
  nowMs: number,
  cfg: Pick<DevlabConfig, "pickupDeadlineMin" | "poolDownMin">,
  env: {
    repoStrixInProgress: number;
    rig3Free: boolean;
  },
): {
  action: "wait" | "started" | "start_fallback_and_race";
  status?: "FALLBACK_RACING" | "DEVLAB_POOL_DOWN";
  cancelDevlab: false;
  fallbackTarget?: "local" | "rig3" | "wait_local_slot";
  notifySupervisor: boolean;
  waitedMin: number;
  reason: string;
} {
  if (runRec.status === "in_progress" || runRec.runnerName || runRec.startedAt) {
    return { action: "started", cancelDevlab: false, notifySupervisor: false, waitedMin: 0, reason: `runner started (${runRec.runnerName || "in_progress"})` };
  }
  const waitedMs = Math.max(0, nowMs - Date.parse(runRec.createdAt));
  const waitedMin = waitedMs / 60_000;
  const priority: DevlabPriority = runRec.priority ?? "perf";
  const deadlineMs = pickupDeadlineMs(cfg, priority);
  const poolDownMin = cfg.poolDownMin ?? 30;
  const isTimingFree = runRec.jobKind === "timing-free";
  // Never re-queue on DevLab in the same priority; if rig3 is busy for a timed A/B, take the front local/rig3 slot while keeping DevLab queued!
  const fallbackTarget: "local" | "rig3" | "wait_local_slot" = isTimingFree
    ? "local"
    : env.rig3Free
      ? "rig3"
      : "wait_local_slot";

  // Rule 9: Dead pool check (>30 min queued while 0 strix-label jobs anywhere in repo are in_progress)
  if (waitedMin > poolDownMin && env.repoStrixInProgress === 0) {
    return {
      action: "start_fallback_and_race",
      status: "DEVLAB_POOL_DOWN",
      cancelDevlab: false,
      fallbackTarget,
      notifySupervisor: true,
      waitedMin: Math.round(waitedMin * 10) / 10,
      reason: `DEVLAB_POOL_DOWN: queued ${waitedMin.toFixed(1)} min (> ${poolDownMin} min) with 0 strix jobs in_progress; starting ${fallbackTarget} fallback (keeping DevLab queued until fallback finishes)`,
    };
  }

  // Rule 1 & 2: Pick-up deadline by priority -> start fallback & race (NEVER cancel queued DevLab job or re-queue!)
  if (deadlineMs !== null && waitedMs >= deadlineMs) {
    return {
      action: "start_fallback_and_race",
      status: "FALLBACK_RACING",
      cancelDevlab: false,
      fallbackTarget,
      notifySupervisor: true,
      waitedMin: Math.round(waitedMin * 10) / 10,
      reason: `pickup deadline reached (${priority}: ${waitedMin.toFixed(1)} min >= ${(deadlineMs / 60_000).toFixed(0)} min); starting ${fallbackTarget} fallback and racing (DevLab job kept queued to preserve queue position)`,
    };
  }

  return {
    action: "wait",
    cancelDevlab: false,
    notifySupervisor: false,
    waitedMin: Math.round(waitedMin * 10) / 10,
    reason: deadlineMs === null
      ? `queued ${waitedMin.toFixed(1)} min (${priority}: no pick-up deadline)`
      : `queued ${waitedMin.toFixed(1)} min (< ${(deadlineMs / 60_000).toFixed(0)} min ${priority} deadline)`,
  };
}

/**
 * Rule 3: Race the critical path. Gating checks run on DevLab AND keep their local/rig3 slot;
 * whichever finishes first wins and cancels the other so the critical path never waits solely on DevLab.
 */
export function resolveCriticalPathRace(
  devlab: { state: "queued" | "in_progress" | "completed" | "failed"; finishedAtMs?: number },
  local: { state: "queued" | "in_progress" | "completed" | "failed"; finishedAtMs?: number },
): { winner: "devlab" | "local" | "none"; cancelTarget: "devlab" | "local" | "none" } {
  const dDone = devlab.state === "completed";
  const lDone = local.state === "completed";
  if (!dDone && !lDone) return { winner: "none", cancelTarget: "none" };
  if (dDone && !lDone) return { winner: "devlab", cancelTarget: local.state === "queued" || local.state === "in_progress" ? "local" : "none" };
  if (lDone && !dDone) return { winner: "local", cancelTarget: devlab.state === "queued" || devlab.state === "in_progress" ? "devlab" : "none" };
  // Both completed: earliest completion wins, no cancellation needed
  const dTs = devlab.finishedAtMs ?? 0;
  const lTs = local.finishedAtMs ?? 0;
  return { winner: dTs <= lTs ? "devlab" : "local", cancelTarget: "none" };
}

/**
 * Rule 6: Priority by dispatch order. When a higher-priority job arrives while lower-priority runs are
 * still QUEUED (never `in_progress`), cancel the lower queued runs, dispatch the high-priority job first,
 * then re-dispatch the lower ones behind it.
 */
export function planReprioritize(
  runs: DevlabRunRecord[],
  incomingPriority: DevlabPriority,
): { cancelBatchIds: string[]; redispatchBatchIds: string[]; untouchedInProgressIds: string[] } {
  const inRank = DEVLAB_PRIORITY_RANK[incomingPriority];
  const cancelBatchIds: string[] = [];
  const untouchedInProgressIds: string[] = [];

  for (const r of runs) {
    const rRank = DEVLAB_PRIORITY_RANK[r.priority ?? "perf"];
    if (rRank >= inRank) continue;
    if (r.status === "queued" && !r.startedAt && !r.runnerName) {
      cancelBatchIds.push(r.batchId);
    } else if (r.status === "in_progress") {
      untouchedInProgressIds.push(r.batchId);
    }
  }
  return { cancelBatchIds, redispatchBatchIds: [...cancelBatchIds], untouchedInProgressIds };
}

/**
 * Rule 8: Learn the queue. Compute empirical p50/p90 dispatch->start wait and runtime from historical
 * queueSamples in runs.json, and advise whether DevLab or local/rig3 is faster for a given job.
 */
export function summarizeQueueWait(samples: DevlabQueueSample[]): {
  count: number;
  waitP50Min: number;
  waitP90Min: number;
  runP50Min: number;
  runP90Min: number;
} {
  const pct = (arr: number[], p: number): number => {
    if (!arr.length) return 0;
    const s = [...arr].sort((a, b) => a - b);
    const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
    return Math.round(s[idx] * 10) / 10;
  };
  const waits = samples.map((s) => s.waitMin).filter((v): v is number => typeof v === "number" && v >= 0);
  const runs = samples.map((s) => s.runMin).filter((v): v is number => typeof v === "number" && v >= 0);
  return {
    count: waits.length,
    waitP50Min: pct(waits, 50),
    waitP90Min: pct(waits, 90),
    runP50Min: pct(runs, 50),
    runP90Min: pct(runs, 90),
  };
}

export interface DevlabPtBucketStats {
  byHourPt: Record<string, { count: number; waitP50Min: number; waitP90Min: number; waitMaxMin: number }>;
  afternoonRush: { count: number; waitP50Min: number; waitP90Min: number; waitMaxMin: number };
  offPeak: { count: number; waitP50Min: number; waitP90Min: number; waitMaxMin: number };
}

/** Bucket wait samples by Pacific Time hour (0..23) and afternoon rush [12, 17) PT vs off-peak. */
export function summarizeQueueWaitByPtHour(samples: DevlabQueueSample[]): DevlabPtBucketStats {
  const buckets = new Map<number, DevlabQueueSample[]>();
  const rush: DevlabQueueSample[] = [];
  const off: DevlabQueueSample[] = [];
  for (const s of samples) {
    const h = s.timeOfDayPt ?? (s.dispatchedAt ? ptHourOf(s.dispatchedAt) : 0);
    const arr = buckets.get(h) ?? [];
    arr.push(s);
    buckets.set(h, arr);
    if (h >= 12 && h < 17) rush.push(s);
    else off.push(s);
  }
  const agg = (arr: DevlabQueueSample[]) => {
    const st = summarizeQueueWait(arr);
    const ws = arr.map((x) => x.waitMin).filter((v): v is number => typeof v === "number" && v >= 0);
    const maxW = ws.length ? Math.max(...ws) : 0;
    return { count: st.count, waitP50Min: st.waitP50Min, waitP90Min: st.waitP90Min, waitMaxMin: Math.round(maxW * 10) / 10 };
  };
  const byHourPt: DevlabPtBucketStats["byHourPt"] = {};
  for (let h = 0; h < 24; h++) {
    const arr = buckets.get(h);
    if (arr && arr.length) byHourPt[String(h).padStart(2, "0")] = agg(arr);
  }
  return { byHourPt, afternoonRush: agg(rush), offPeak: agg(off) };
}

export function chooseBackendByQueue(
  samples: DevlabQueueSample[],
  priority: DevlabPriority,
  localOrRig3EtaMin: number,
  cfg: Pick<DevlabConfig, "pickupDeadlineMin" | "raceCriticalPath">,
  opts?: { nowMs?: number; deferrable?: boolean },
): {
  route: "devlab" | "local_or_rig3" | "race_both" | "defer_until_offpeak";
  suggestedDeadlineMin: number | null;
  deferUntilIso?: string;
  ptHour?: number;
  bucketUsed?: "pt_hour" | "pt_window" | "all";
  reason: string;
} {
  const nowMs = opts?.nowMs ?? Date.now();
  const ptHour = ptHourOf(nowMs);
  const inRush = ptHour >= 12 && ptHour < 17;
  const baseDeadline = cfg.pickupDeadlineMin && priority in cfg.pickupDeadlineMin
    ? cfg.pickupDeadlineMin[priority]
    : (priority === "critical" ? 45 : priority === "perf" ? 130 : null);

  // Critical jobs ALWAYS go out at once (never deferred even if deferrable=true is passed).
  if (opts?.deferrable && priority !== "critical" && inRush) {
    const deferUntilIso = nextOffPeakPtIso(nowMs);
    return {
      route: "defer_until_offpeak",
      suggestedDeadlineMin: baseDeadline,
      deferUntilIso,
      ptHour,
      bucketUsed: "pt_window",
      reason: `deferrable ${priority} job created at ${String(ptHour).padStart(2, "0")}:xx PT (12:00-17:00 PT afternoon rush); waiting locally until 17:30 PT (${deferUntilIso})`,
    };
  }

  // Bucket by PT hour (>=5 samples) -> PT window (rush vs off-peak, >=5 samples) -> all samples.
  const hourSamples = samples.filter((s) => (s.timeOfDayPt ?? (s.dispatchedAt ? ptHourOf(s.dispatchedAt) : -1)) === ptHour);
  const winSamples = samples.filter((s) => {
    const h = s.timeOfDayPt ?? (s.dispatchedAt ? ptHourOf(s.dispatchedAt) : -1);
    return h >= 0 && (inRush ? (h >= 12 && h < 17) : (h < 12 || h >= 17));
  });
  let stats = summarizeQueueWait(samples);
  let bucketUsed: "pt_hour" | "pt_window" | "all" = "all";
  if (hourSamples.length >= 5) {
    stats = summarizeQueueWait(hourSamples);
    bucketUsed = "pt_hour";
  } else if (winSamples.length >= 5) {
    stats = summarizeQueueWait(winSamples);
    bucketUsed = "pt_window";
  }

  const suggestedDeadlineMin = baseDeadline === null
    ? null
    : (stats.count >= 5 ? Math.min(baseDeadline, Math.max(30, Math.ceil(stats.waitP90Min * 1.25))) : baseDeadline);
  if (priority === "critical" && cfg.raceCriticalPath) {
    return { route: "race_both", suggestedDeadlineMin, ptHour, bucketUsed, reason: "critical path always races DevLab + local/rig3" };
  }
  if (stats.count >= 5 && stats.waitP50Min + stats.runP50Min > localOrRig3EtaMin * 1.5 && localOrRig3EtaMin <= 20) {
    return {
      route: "local_or_rig3",
      suggestedDeadlineMin,
      ptHour,
      bucketUsed,
      reason: `learned queue p50 (${bucketUsed}@${String(ptHour).padStart(2, "0")}PT: ${stats.waitP50Min}+${stats.runP50Min}m) much slower than local/rig3 ETA (${localOrRig3EtaMin}m)`,
    };
  }
  return {
    route: "devlab",
    suggestedDeadlineMin,
    ptHour,
    bucketUsed,
    reason: `DevLab preferred (${bucketUsed}@${String(ptHour).padStart(2, "0")}PT, wait p50=${stats.waitP50Min}m, p90=${stats.waitP90Min}m)`,
  };
}

/**
 * Two-stage perf funnel — Stage 1 DevLab Screen evaluator (85 W NucBox paired RELATIVE deltas ONLY!).
 *
 * Pass criteria:
 *  - Runner healthy (not degraded);
 *  - >= +1.0% on ANY headline metric (dec, code, dec32k, pf2k, pf8k, pf32k, c4, or agentic long-ctx)
 *    with its CI strictly clear of 0 (`ciLowPct > 0`);
 *  - NO screened metric worse than -1.0% (`deltaPct >= -1.0`).
 *
 * Passers advance to Stage 2: rig3 paired confirm -> gates -> kept.
 */
export interface DevlabScreenMetricDelta {
  deltaPct: number;
  ciLowPct: number;
  ciHighPct: number;
}

/**
 * Empirical max |A/A delta| (%) per metric observed on multi-runner DevLab A/A calibration
 * (aa-r1..r3, immutable 2cc3427c9394 on both sides; auto-updated when all 8 runners finish).
 * Represents between-job side/order/warmth variance that per-job 3-pair ABBA CIs miss!
 */
export const DEVLAB_AA_NOISE_FLOOR_PCT: Record<string, number> = {
  decode: 0.35,
  dec: 0.35,
  decode_2k: 3.57,
  dec2k: 3.57,
  decode_32k: 2.07,
  dec32k: 2.07,
  prefill_1k: 0.11,
  pf1k: 0.11,
  prefill_2k: 0.29,
  pf2k: 0.29,
  prefill_8k: 0.36,
  pf8k: 0.36,
  prefill_16k: 0.11,
  pf16k: 0.11,
  prefill_32k: 0.08,
  pf32k: 0.08,
  streams4: 1.92,
  c4: 1.92,
};

/**
 * Per-metric DevLab screen bands = max(1.5 * observed max |A/A delta|, conservative floor):
 *   decode_2k >= +-5.4%, c4 >= +-2.9%, decode_32k >= +-3.1%, decode >= +-1.0%, prefill >= +-1.0%.
 * Effective paired CIs are ALSO inflated by +-DEVLAB_AA_NOISE_FLOOR_PCT (between-job variance).
 */
export const DEVLAB_REGRESSION_BAND_PCT: Record<string, number> = {
  decode: 1.0,
  dec: 1.0,
  decode_2k: 5.4,
  dec2k: 5.4,
  decode_32k: 3.1,
  dec32k: 3.1,
  prefill_1k: 1.0,
  pf1k: 1.0,
  prefill_2k: 1.0,
  pf2k: 1.0,
  prefill_8k: 1.0,
  pf8k: 1.0,
  prefill_16k: 1.0,
  pf16k: 1.0,
  prefill_32k: 1.0,
  pf32k: 1.0,
  streams4: 2.9,
  c4: 2.9,
};

/** Enforce immutable 40-char hex commit SHA pinning on HF card refs (`owner/repo@<40-hex>`). */
export function assertImmutableShaPin(card: string, role: string): void {
  const m = String(card || "").match(/@([0-9a-f]{40})$/i);
  if (!m) {
    throw new Error(`devlab ${role} card must pin an immutable 40-char hex SHA (got "${card}"; mutable refs like @main/@dev can drift mid-queue)`);
  }
}

export const TRADE_REBUILD_INSTRUCTION =
  "clean rebuild first; gate only if clean (decode: bitwise across the boundary or no mid-generation flip; prefill: fixed threshold covered by chunking/prefix-reuse)";

export interface GatedCandidateEvidence {
  /** Whether the candidate gates behavior on shape/length/regime ("yes" | "no"). */
  gated: "yes" | "no";
  /** Human-readable gate condition when gated === "yes" (e.g. "prefill_len >= 16384"). */
  gateCondition?: string | null;
  /** Which path is gated: prefill, decode, or both. */
  gateKind?: "prefill" | "decode" | "both";
  /** Boundary covered by chunking gate on both sides of the threshold. */
  chunkingBothSidesPass?: boolean;
  /** Boundary covered by prefix_reuse gate on both sides of the threshold. */
  prefixReuseBothSidesPass?: boolean;
  /** For decode gates: bitwise identity across the gate boundary. */
  decodeBitwiseAcrossGate?: boolean;
  /** For decode gates: explicit proof that the gate condition cannot flip mid-generation. */
  cannotFlipMidGenerationProof?: string;
}

/**
 * User rule (TRADE rebuilds & gated keeps): clean non-gated rebuild is preferred.
 * Any gated candidate MUST carry `gated: "yes"` + `gateCondition` and show:
 *   1. Boundary covered by chunking + prefix_reuse on both sides;
 *   2. For decode gates: bitwise identity across the gate OR proof the gate cannot flip mid-generation.
 * Refuses to keep a gated candidate missing any required evidence.
 */
export function validateGatedKeepEvidence(ev?: GatedCandidateEvidence | null): {
  allowed: boolean;
  gated: "yes" | "no";
  gateCondition: string | null;
  missing: string[];
  reason: string;
} {
  if (!ev || ev.gated === "no") {
    return { allowed: true, gated: "no", gateCondition: null, missing: [], reason: "non-gated candidate (preferred)" };
  }
  const missing: string[] = [];
  const cond = (ev.gateCondition ?? "").trim();
  if (!cond) missing.push("gateCondition (must state exact boundary condition)");
  if (!ev.chunkingBothSidesPass) missing.push("chunkingBothSidesPass (boundary covered by chunking on both sides)");
  if (!ev.prefixReuseBothSidesPass) missing.push("prefixReuseBothSidesPass (boundary covered by prefix_reuse on both sides)");
  if (ev.gateKind === "decode" || ev.gateKind === "both") {
    const hasProof = typeof ev.cannotFlipMidGenerationProof === "string" && ev.cannotFlipMidGenerationProof.trim().length >= 8;
    if (!ev.decodeBitwiseAcrossGate && !hasProof) {
      missing.push("decode gate requires decodeBitwiseAcrossGate=true OR cannotFlipMidGenerationProof");
    }
  }
  if (missing.length > 0) {
    return {
      allowed: false,
      gated: "yes",
      gateCondition: cond || null,
      missing,
      reason: `REFUSED_GATED_MISSING_EVIDENCE: ${missing.join("; ")}`,
    };
  }
  return {
    allowed: true,
    gated: "yes",
    gateCondition: cond,
    missing: [],
    reason: `gated keep evidence verified (${cond})`,
  };
}

const LIVE_AA_CALIBRATION_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "aa_calibration.json",
);

/** Load live 8-runner A/A calibration bands & between-job max|delta| on every evaluation (skipped under unit tests unless explicitly passed). */
function readLiveAaCalibration(
  calibPath = LIVE_AA_CALIBRATION_PATH,
  matchedNonce = false,
): {
  bands?: Record<string, number>;
  noise?: Record<string, number>;
} {
  if (process.env.LOOM_DISTRO_TEST === "1" && calibPath === LIVE_AA_CALIBRATION_PATH) return {};
  if (!fs.existsSync(calibPath)) return {};
  try {
    const d = JSON.parse(fs.readFileSync(calibPath, "utf-8"));
    const bands: Record<string, number> = {};
    const noise: Record<string, number> = {};
    // Use matched-nonce bands ONLY when the job actually ran with paired `--seed` nonces AND matched calibration exists!
    const useMatched = matchedNonce && d?.matchedNonceRecommendedBandsPct && Object.keys(d.matchedNonceRecommendedBandsPct).length > 0;
    const bandSrc = useMatched ? d.matchedNonceRecommendedBandsPct : d?.recommendedBandsPct;
    const metricSrc = useMatched ? d.matchedNonceMetrics : d?.metrics;
    if (bandSrc && typeof bandSrc === "object") {
      for (const [k, v] of Object.entries(bandSrc)) {
        if (typeof v === "number" && v > 0) bands[k] = v;
      }
    }
    if (metricSrc && typeof metricSrc === "object") {
      for (const [k, v] of Object.entries(metricSrc as Record<string, any>)) {
        if (typeof v?.maxAbsDeltaPct === "number" && v.maxAbsDeltaPct >= 0) noise[k] = v.maxAbsDeltaPct;
        if (typeof v?.band15xPct === "number" && v.band15xPct > 0) bands[k] = v.band15xPct;
      }
    }
    return {
      bands: Object.keys(bands).length ? bands : undefined,
      noise: Object.keys(noise).length ? noise : undefined,
    };
  } catch {
    return {};
  }
}

export function evaluateDevlabPerfScreen(
  metrics: Record<string, DevlabScreenMetricDelta>,
  opts?: {
    runnerDegraded?: boolean;
    matchedNonce?: boolean;
    minGainPct?: number;
    tradeMinGainPct?: number;
    maxDropPct?: number;
    noiseFloorPct?: Record<string, number>;
    regressionBandPct?: Record<string, number>;
    calibrationPath?: string;
  },
): {
  decision: "PASS_TO_RIG3" | "TRADE" | "REJECT" | "INFRA_ERROR";
  winners: Array<{ metric: string; deltaPct: number; ciLowPct: number }>;
  tradeWinners: Array<{ metric: string; deltaPct: number; ciLowPct: number }>;
  regressions: Array<{ metric: string; deltaPct: number; ciHighPct: number; bandPct: number }>;
  reason: string;
} {
  if (opts?.runnerDegraded) {
    return { decision: "INFRA_ERROR", winners: [], tradeWinners: [], regressions: [], reason: "DevLab runner degraded (not a perf verdict)" };
  }
  const minGain = opts?.minGainPct ?? 1.0;
  const tradeMinGain = opts?.tradeMinGainPct ?? 2.0;
  const defaultMaxDrop = opts?.maxDropPct ?? 1.0;
  const liveCal = readLiveAaCalibration(opts?.calibrationPath ?? LIVE_AA_CALIBRATION_PATH, Boolean(opts?.matchedNonce));
  const noiseMap = { ...DEVLAB_AA_NOISE_FLOOR_PCT, ...(liveCal.noise ?? {}), ...(opts?.noiseFloorPct ?? {}) };
  const regBandMap = { ...DEVLAB_REGRESSION_BAND_PCT, ...(liveCal.bands ?? {}), ...(opts?.regressionBandPct ?? {}) };
  const entries = Object.entries(metrics);
  if (entries.length === 0) {
    return { decision: "INFRA_ERROR", winners: [], tradeWinners: [], regressions: [], reason: "no paired relative screen metrics recorded" };
  }
  const winners: Array<{ metric: string; deltaPct: number; ciLowPct: number }> = [];
  const tradeWinners: Array<{ metric: string; deltaPct: number; ciLowPct: number }> = [];
  const regressions: Array<{ metric: string; deltaPct: number; ciHighPct: number; bandPct: number }> = [];
  for (const [metric, m] of entries) {
    const aaBetweenJobPct = noiseMap[metric] ?? 0.5;
    // Band = max(1.5 * observed max |A/A delta|, per-metric floor); inflate per-job CI by +-aaBetweenJobPct
    // so overconfident 3-pair ABBA CIs never fire on systematic fun/staging side effects!
    const bandPct = opts?.maxDropPct !== undefined
      ? defaultMaxDrop
      : Math.max(regBandMap[metric] ?? defaultMaxDrop, Math.round(aaBetweenJobPct * 1.5 * 100) / 100);
    const effMinGain = Math.max(minGain, bandPct);
    const effCiLow = Math.round((m.ciLowPct - aaBetweenJobPct) * 100) / 100;
    const effCiHigh = Math.round((m.ciHighPct + aaBetweenJobPct) * 100) / 100;
    // Reject on regression ONLY if delta exceeds band AND A/A-inflated CI is strictly clear below 0!
    if (m.deltaPct < -bandPct && effCiHigh < 0) {
      regressions.push({ metric, deltaPct: m.deltaPct, ciHighPct: effCiHigh, bandPct });
    }
    if (m.deltaPct >= effMinGain && effCiLow > 0) {
      winners.push({ metric, deltaPct: m.deltaPct, ciLowPct: effCiLow });
    }
    if (m.deltaPct >= Math.max(tradeMinGain, bandPct) && effCiLow > 0) {
      tradeWinners.push({ metric, deltaPct: m.deltaPct, ciLowPct: effCiLow });
    }
  }
  if (regressions.length > 0) {
    // User rule: TRADE = any headline metric >= +2% with CI clear of 0 even when another metric regresses -> back to Neon as clean rebuild task first!
    if (tradeWinners.length > 0) {
      return {
        decision: "TRADE",
        winners,
        tradeWinners,
        regressions,
        reason: `TRADE -> ${TRADE_REBUILD_INSTRUCTION}: wins ${tradeWinners.map((w) => `${w.metric} +${w.deltaPct.toFixed(2)}% [CI>${w.ciLowPct.toFixed(2)}%]`).join(", ")} vs reg ${regressions.map((r) => `${r.metric}=${r.deltaPct.toFixed(2)}%`).join(", ")}`,
      };
    }
    return {
      decision: "REJECT",
      winners,
      tradeWinners,
      regressions,
      reason: `screen regression clear below 0: ${regressions.map((r) => `${r.metric}=${r.deltaPct.toFixed(2)}% [CI<${r.ciHighPct.toFixed(2)}%, band=-${r.bandPct}%]`).join(", ")}`,
    };
  }
  if (winners.length > 0) {
    return {
      decision: "PASS_TO_RIG3",
      winners,
      tradeWinners,
      regressions: [],
      reason: `STAGE 1 SCREEN PASS -> queue rig3 confirm (${winners.map((w) => `${w.metric} +${w.deltaPct.toFixed(2)}% [CI>${w.ciLowPct.toFixed(2)}%]`).join(", ")})`,
    };
  }
  return {
    decision: "REJECT",
    winners: [],
    tradeWinners: [],
    regressions: [],
    reason: `no headline metric >= +${minGain}% with CI clear of 0`,
  };
}

/**
 * Build a bundled DevLab perf-screen PR spec (up to 3 candidates per PR, 1 packed paired ABBA >=3-pair job each)
 * comparing each candidate against `baseCard` (e.g. `<user>/inkling2-loom-candidates@<sha>`).
 */
export function buildDevlabPerfScreenBatchSpec(opts: {
  baseCard: string;
  sdk: string;
  candidates: Array<{ name: string; card: string }>;
  pairs?: number;
  runner?: string;
  maxJobsPerPr?: number;
}): {
  _comment: string;
  runner: string;
  card: string;
  sdk: string;
  memory_bytes: number;
  kit: null;
  carried: true;
  llamacpp: string;
  llama_spec: string;
  jobs: Array<Record<string, unknown>>;
} {
  const maxJobs = Math.min(3, opts.maxJobsPerPr ?? 3);
  if (opts.candidates.length === 0 || opts.candidates.length > maxJobs) {
    throw new Error(`perf screen PR bundle requires 1..${maxJobs} candidates (got ${opts.candidates.length})`);
  }
  // Always pin BASE by immutable 40-char SHA (PR #1813 lesson: @main moved mid-queue and turned A/B into A/A!)
  assertImmutableShaPin(opts.baseCard, "base");
  const pairs = Math.max(3, opts.pairs ?? 3);
  const runner = opts.runner ?? "strix";
  // Fix fun/staging asymmetry:
  //   1. Add a warm-up session per side (randomized first-warmup side),
  //   2. Randomize which side runs first per ABBA pair (deterministic hash of candidate name + pair index -> eliminates systematic fun-first bias!),
  //   3. Identical pinned fetch/install path for both sides.
  const hashBit = (s: string, i: number) => {
    let h = 2166136261 ^ i;
    for (let k = 0; k < s.length; k++) {
      h ^= s.charCodeAt(k);
      h = Math.imul(h, 16777619);
    }
    return (h >>> 0) & 1;
  };
  const makeStepsFor = (candName: string) => {
    const shortOut: string[] = [];
    const longOut: string[] = [];
    const warmSwap = hashBit(candName, 99) === 1;
    shortOut.push(warmSwap ? "perf:staging:1" : "perf:fun:1", warmSwap ? "perf:fun:1" : "perf:staging:1");
    for (let i = 0; i < pairs; i++) {
      const flip = hashBit(candName, i) === 1;
      const a = flip ? "staging" : "fun";
      const b = flip ? "fun" : "staging";
      shortOut.push(`perf:${a}:1`, `perf:${b}:1`);
      longOut.push(`perf:${a}:1:long`, `perf:${b}:1:long`);
    }
    const c4Flip = hashBit(candName, 77) === 1;
    const c4Out = c4Flip
      ? ["c4:stagingnd", "c4:funnd", "c4:funnd", "c4:stagingnd"]
      : ["c4:funnd", "c4:stagingnd", "c4:stagingnd", "c4:funnd"];
    return [...shortOut, ...longOut, ...c4Out];
  };
  const jobs = opts.candidates.map((c) => {
    assertImmutableShaPin(c.card, `candidate(${c.name})`);
    return {
      name: `sab-screen-${c.name}`.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 60),
      runner,
      card: "loom-fun/unsloth-Inkling-2-Mini-loom",
      sdk: opts.sdk,
      memory_bytes: 55000000000,
      kit: null,
      carried: true,
      paired_seeds: true,
      pool_backing: "fixed",
      serve_args: ["--pool_backing=fixed"],
      llamacpp: "b1394",
      llama_spec: "--spec-type draft-dspark --spec-draft-model {drafter} --spec-draft-n-max 3 -ngld 99",
      variants: [
        { name: "fun", card: opts.baseCard, sdk: opts.sdk },
        { name: "staging", card: c.card, sdk: opts.sdk },
        { name: "funnd", card: opts.baseCard, sdk: opts.sdk, execution: { draft_depth: 0 } },
        { name: "stagingnd", card: c.card, sdk: opts.sdk, execution: { draft_depth: 0 } },
      ],
      steps: makeStepsFor(c.name),
    };
  });
  return {
    _comment: `Overnight Stage-1 DevLab perf screen (${pairs}-pair ABBA short+long+c4, relative deltas only) vs ${opts.baseCard}. HF_TOKEN stripped & asserted unset.`,
    runner,
    card: "loom-fun/unsloth-Inkling-2-Mini-loom",
    sdk: opts.sdk,
    memory_bytes: 55000000000,
    kit: null,
    carried: true,
    llamacpp: "b1394",
    llama_spec: "--spec-type draft-dspark --spec-draft-model {drafter} --spec-draft-n-max 3 -ngld 99",
    jobs,
  };
}

/**
 * Map DevLab paired ABBA + gate artifacts to a standard harness TrialVerdict.
 *
 * Rules:
 * - Degraded runner (>10% old-vs-card drift) or gate infraError -> INFRA_ERROR (never false rejection);
 * - Any failing gate / determinism / pairs / textmatch -> rejected;
 * - Any guard regression beyond guardMaxDropPct -> rejected;
 * - Primary metric must clear minGainPct (and ciLowPct > 0 when CI is present) -> kept, else rejected.
 */
export function parseDevlabVerdict(
  ab: DevlabAbArtifact | null,
  gates: DevlabGateArtifact | null,
  opts: {
    primaryMetric: string;
    minGainPct?: number;
    guardMetrics?: string[];
    guardMaxDropPct?: number;
    perfExemptReason?: string;
  },
): DevlabVerdict {
  const reasons: string[] = [];
  if (gates?.infraError) {
    return {
      verdict: "INFRA_ERROR",
      reasons: [`gate infra error: ${gates.infraReason || "unknown"}`],
      runner: ab?.runner,
    };
  }
  if (ab?.degradedRunner || (typeof ab?.oldVsCardDriftPct === "number" && Math.abs(ab.oldVsCardDriftPct) > 10)) {
    return {
      verdict: "INFRA_ERROR",
      reasons: [
        `degraded DevLab runner (${ab?.runner ?? "unknown"}): ${ab?.degradedReason || `old-vs-card drift ${ab?.oldVsCardDriftPct}% > 10%`}`,
      ],
      runner: ab?.runner,
    };
  }

  // Gate checks
  if (gates) {
    if (!gates.pass) reasons.push("gates:full failed");
    if (gates.determinismPass === false) reasons.push("multi-session determinism failed");
    if (gates.pairsPass === false) reasons.push("prefix-reuse pairs check failed");
  }
  if (ab) {
    if (ab.textmatchStagingPass === false) reasons.push("textmatch:staging failed");
  }
  if (reasons.length > 0) {
    return { verdict: "rejected", reasons, runner: ab?.runner };
  }

  if (!ab) {
    if (gates?.pass) {
      return { verdict: "kept", reasons: ["timing-free gates passed (no ABBA requested)"] };
    }
    return { verdict: "INFRA_ERROR", reasons: ["no DevLab ABBA or gate artifact provided"] };
  }

  const pm = ab.metrics[opts.primaryMetric];
  if (!pm) {
    return {
      verdict: "INFRA_ERROR",
      reasons: [`primary metric ${opts.primaryMetric} missing from DevLab ABBA artifact`],
      runner: ab.runner,
    };
  }

  // Guard checks (skipped only with explicit perfExemptReason)
  const maxDrop = opts.guardMaxDropPct ?? 2.0;
  if (!opts.perfExemptReason) {
    for (const g of opts.guardMetrics ?? []) {
      const gm = ab.metrics[g];
      if (!gm) continue;
      if (gm.deltaPct < -maxDrop) {
        reasons.push(`guard ${g} regressed ${gm.deltaPct.toFixed(2)}% (< -${maxDrop}%)`);
      }
    }
    if (reasons.length > 0) {
      return {
        verdict: "rejected",
        reasons,
        primaryMetric: opts.primaryMetric,
        primaryDeltaPct: pm.deltaPct,
        primaryCiLowPct: pm.ciLowPct,
        runner: ab.runner,
      };
    }

    const minGain = opts.minGainPct ?? 0.5;
    if (pm.deltaPct < minGain) {
      return {
        verdict: "rejected",
        reasons: [`primary ${opts.primaryMetric} delta ${pm.deltaPct.toFixed(2)}% < minGainPct ${minGain}%`],
        primaryMetric: opts.primaryMetric,
        primaryDeltaPct: pm.deltaPct,
        primaryCiLowPct: pm.ciLowPct,
        runner: ab.runner,
      };
    }
    if (typeof pm.ciLowPct === "number" && pm.ciLowPct <= 0) {
      return {
        verdict: "rejected",
        reasons: [`primary ${opts.primaryMetric} CI crosses zero (ciLowPct=${pm.ciLowPct.toFixed(2)}%)`],
        primaryMetric: opts.primaryMetric,
        primaryDeltaPct: pm.deltaPct,
        primaryCiLowPct: pm.ciLowPct,
        runner: ab.runner,
      };
    }
  } else {
    reasons.push(`perf exempt: ${opts.perfExemptReason}`);
  }

  reasons.push(`primary ${opts.primaryMetric} ${pm.deltaPct >= 0 ? "+" : ""}${pm.deltaPct.toFixed(2)}%`);
  return {
    verdict: "kept",
    reasons,
    primaryMetric: opts.primaryMetric,
    primaryDeltaPct: pm.deltaPct,
    primaryCiLowPct: pm.ciLowPct,
    runner: ab.runner,
  };
}

/**
 * Build the exact cleanup commands when a local fallback wins a P0 gates race against a DevLab PR:
 * cancels the losing workflow run AND closes the losing draft PR with `--delete-branch` so no orphan PRs remain.
 */
export function buildRaceLoserPrCleanupArgs(prNumber: number, repo = "loom-fun/loom-skills", reason = "local gates:full won the race, PASS"): string[] {
  return ["pr", "close", String(prNumber), "--repo", repo, "--delete-branch", "--comment", reason];
}

/**
 * Mandatory ownership-gated PR cleanup check (user directive 2026-12-02):
 * Returns allowed=true ONLY when ALL hold:
 *  1. PR is in our harness runs registry;
 *  2. PR author matches authenticated user (never touch Jeremy's or another engineer's PR);
 *  3. PR head branch starts with `branchPrefix` (e.g. "exp/loom-distro-", never hand-opened PRs);
 *  4. Every matrix job in the PR has completed AND artifacts have been durably ingested into the ledger;
 *  5. PR is still OPEN.
 */
export function shouldCleanupPr(
  pr: DevlabPrInfo,
  runRec: DevlabRunRecord | undefined,
  authUser: string,
  branchPrefix: string,
): { allowed: boolean; reason: string } {
  if (!runRec || runRec.prNumber !== pr.number) {
    return { allowed: false, reason: `PR #${pr.number} is not registered in harness devlab runs` };
  }
  if (!authUser || pr.authorLogin !== authUser) {
    return { allowed: false, reason: `PR #${pr.number} author ${pr.authorLogin} != authenticated user ${authUser}` };
  }
  if (!branchPrefix || !pr.headRefName.startsWith(branchPrefix) || pr.headRefName !== runRec.prBranch) {
    return { allowed: false, reason: `PR #${pr.number} branch ${pr.headRefName} does not match harness prefix ${branchPrefix}` };
  }
  if (pr.state !== "OPEN") {
    return { allowed: false, reason: `PR #${pr.number} is already ${pr.state}` };
  }
  if (!pr.allJobsCompleted) {
    return { allowed: false, reason: `PR #${pr.number} still has unfinished jobs` };
  }
  if (!runRec.ingestedAt) {
    return { allowed: false, reason: `PR #${pr.number} artifacts have not yet been ingested into ledger` };
  }
  return { allowed: true, reason: "all jobs finished, artifacts ingested, ownership verified" };
}

/**
 * Mandatory HF candidate branch cleanup planner (user directive 2026-12-02):
 * Deletes every candidate branch `exp-<trial>` in the candidate repo after ingestion
 * UNLESS the trial became a champion (retained if verdict === "kept" or listed in active championBranches).
 * Never returns `main`, `dev`, or any branch on the real repo.
 */
export function planBranchCleanup(
  runRec: DevlabRunRecord,
  activeChampionBranches: Iterable<string>,
  baselineRepo?: string,
  referencedActiveRefs?: Iterable<string>,
): { deleteBranches: Array<{ repo: string; branch: string; trial: string }>; keptBranches: string[] } {
  if (!runRec.ingestedAt) {
    return { deleteBranches: [], keptBranches: runRec.trials.map((t) => t.candidateBranch) };
  }
  const champs = new Set(activeChampionBranches);
  const protectedRefs = new Set<string>(["main", "dev"]);
  for (const r of referencedActiveRefs ?? []) {
    if (r) protectedRefs.add(String(r));
  }
  const deleteBranches: Array<{ repo: string; branch: string; trial: string }> = [];
  const keptBranches: string[] = [];

  const PROTECTED_VERDICTS = new Set(["kept", "TRADE", "PASS_TO_RIG3", "rescreen", "rebuild", "pending"]);
  for (const t of runRec.trials) {
    const br = t.candidateBranch;
    // Never delete kept, TRADE, PASS_TO_RIG3, rescreen/rebuild, champions, protected base-* branches, or ANY ref used by queued/running jobs!
    if (
      (t.verdict && PROTECTED_VERDICTS.has(t.verdict))
      || champs.has(br)
      || protectedRefs.has(br)
      || (br && br.startsWith("base-"))
    ) {
      keptBranches.push(br);
      continue;
    }
    // Immutable 40-char commit SHAs cannot be deleted as branches; skip cleanly without failing PR close!
    if (!br || /^[0-9a-f]{40}$/i.test(br)) {
      continue;
    }
    // Fail-closed safety check: only ever schedule exp-* branches on a non-baseline candidate repo
    assertSafeCandidateTarget(t.candidateRepo, br, baselineRepo);
    deleteBranches.push({ repo: t.candidateRepo, branch: br, trial: t.trial });
  }
  return { deleteBranches, keptBranches };
}

/** Parse `<owner>/<repo>@<rev>` into HuggingFace raw `model.json` URL for pre-dispatch HEAD 200 check. */
export function hfModelJsonUrl(cardRef: string): string {
  const m = String(cardRef || "").trim().match(/^([^@\s]+)@([^\s]+)$/);
  if (!m) throw new Error(`Invalid card ref (expected <repo>@<rev>): ${cardRef}`);
  return `https://huggingface.co/${m[1]}/raw/${m[2]}/model.json`;
}

/**
 * Pre-dispatch fail-closed reachability check: HEAD `model.json` at EVERY base and candidate revision
 * in the batch MUST return HTTP 200 before any DevLab PR is pushed.
 */
export function assertHfCardsReachable(
  cardRefs: string[],
  headStatusFn?: (url: string) => number,
): { ok: true; checked: Array<{ card: string; url: string; status: number }> } {
  const unique = [...new Set(cardRefs.map((c) => String(c || "").trim()).filter(Boolean))];
  if (unique.length === 0) throw new Error("assertHfCardsReachable: no card refs provided");
  const probe = headStatusFn ?? ((url: string) => {
    const out = execFileSync("curl", ["-sS", "-L", "-o", "/dev/null", "-w", "%{http_code}", "--head", "--max-time", "15", url], {
      encoding: "utf-8",
    }).trim();
    return Number.parseInt(out, 10) || 0;
  });
  const checked: Array<{ card: string; url: string; status: number }> = [];
  for (const card of unique) {
    const url = hfModelJsonUrl(card);
    const status = probe(url);
    if (status !== 200) {
      throw new Error(`Pre-dispatch HF check failed (HTTP ${status} != 200): ${card} (${url})`);
    }
    checked.push({ card, url, status });
  }
  return { ok: true, checked };
}

/**
 * Patch BOTH model-ID derivation sites in a loom-skills checkout so Qwen4 (and any package where
 * `model.json['model']['id']` differs from `llm_config.json['model_id']`) always uses the real
 * served model ID:
 *   1. `skills/loom-benchmark/scripts/bench_common.py` (`Package.__init__`): prefer `model.json['model']['id']`
 *      over `llm_config.json['model_id']` (used by agent_golden.py, compare.py, ctx_admit.py, sampling_check.py!).
 *   2. `skills/loom-benchmark/scripts/_lib.sh`: derive `model=` from live `GET $url/v1/models` (fallback:
 *      `model.json['model']['id']` -> `llm_config.json['model_id']`) AND log `LIVE_V1_MODELS: ...`!
 */
export function patchQwen4ModelIdScripts(skillsWt: string): { patchedBenchCommon: boolean; patchedLibSh: boolean } {
  let patchedBenchCommon = false;
  let patchedLibSh = false;

  const bcPath = path.join(skillsWt, "skills", "loom-benchmark", "scripts", "bench_common.py");
  if (fs.existsSync(bcPath)) {
    const orig = `        self.model_id = self.cfg["model_id"]`;
    const next = [
      `        _mj = json.load(open(os.path.join(path, "model.json"))) if os.path.exists(os.path.join(path, "model.json")) else {}`,
      `        self.model_id = (_mj.get("model") or {}).get("id") or self.cfg["model_id"]`,
    ].join("\n");
    const txt = fs.readFileSync(bcPath, "utf-8");
    if (txt.includes(orig)) {
      fs.writeFileSync(bcPath, txt.replace(orig, next));
      patchedBenchCommon = true;
    } else if (txt.includes(`(_mj.get("model") or {}).get("id")`)) {
      patchedBenchCommon = true;
    }
  }

  const libSh = path.join(skillsWt, "skills", "loom-benchmark", "scripts", "_lib.sh");
  if (fs.existsSync(libSh)) {
    const origLine = `model=$("$T" -c "import json;print(json.load(open('$pkg/llm_config.json'))['model_id'])")`;
    const nextLine = [
      `echo "LIVE_V1_MODELS: $(curl -sS --max-time 5 "$url/v1/models" 2>&1 | head -c 400)"`,
      `model=$("$T" -c "import json,urllib.request`,
      `try:`,
      ` d=json.loads(urllib.request.urlopen('$url/v1/models',timeout=5).read()).get('data') or []`,
      ` if d and d[0].get('id'): print(d[0]['id']); raise SystemExit(0)`,
      `except Exception: pass`,
      `print((json.load(open('$pkg/model.json')).get('model') or {}).get('id') or json.load(open('$pkg/llm_config.json'))['model_id'])")`,
      `echo "RESOLVED_GATES_MODEL_ID: $model"`,
    ].join("\n");
    const txt = fs.readFileSync(libSh, "utf-8");
    if (txt.includes(origLine)) {
      fs.writeFileSync(libSh, txt.replace(origLine, nextLine));
      patchedLibSh = true;
    } else if (txt.includes("RESOLVED_GATES_MODEL_ID:")) {
      patchedLibSh = true;
    }
  }

  return { patchedBenchCommon, patchedLibSh };
}

/**
 * Constrain the `"tall"` vision golden prompt in `skills/loom-benchmark/scripts/vision_golden.py`
 * the exact same way `"wide"` is constrained (lines 69-73), eliminating the unconstrained-opening
 * coin flip ("Based on..." vs "Here are...", 1.5-2.3 nats across llama.cpp's own views) while
 * testing the 300x1200 tall grid and M-RoPE color order directly for all models.
 */
export function patchVisionTallConstrainedPrompt(skillsWt: string): { patchedVisionTall: boolean } {
  const vgPath = path.join(skillsWt, "skills", "loom-benchmark", "scripts", "vision_golden.py");
  if (!fs.existsSync(vgPath)) return { patchedVisionTall: false };
  const orig = `    out["tall"] = (im, "List the colors of the circles from top to bottom.")`;
  const next = [
    `    # A constrained question (same reason as "wide" below): an unconstrained opening phrase ("Based on..." vs "Here are...")`,
    `    # coin-flips 1.5-2.3 nats across llama.cpp's own GPU/CPU-encoder views. Fixing the answer format tests the tall grid directly.`,
    `    out["tall"] = (im, "List the colors of the circles from top to bottom. Answer with only the color names, comma-separated.")`,
  ].join("\n");
  const txt = fs.readFileSync(vgPath, "utf-8");
  if (txt.includes(orig)) {
    fs.writeFileSync(vgPath, txt.replace(orig, next));
    return { patchedVisionTall: true };
  }
  if (txt.includes("Answer with only the color names, comma-separated.")) {
    return { patchedVisionTall: true };
  }
  return { patchedVisionTall: false };
}
