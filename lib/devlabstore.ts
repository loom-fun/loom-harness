/**
 * Durable `devlab/runs.json` store, GitHub Actions reconciliation, and mandatory ownership-gated
 * cleanup executor for the AMD DevLab Dispatch backend (D2 Phase 2).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { DevlabConfig } from "./config.ts";
import {
  evaluateQueueHealth,
  planBranchCleanup,
  ptHourOf,
  shouldCleanupPr,
  type DevlabPrInfo,
  type DevlabQueueSample,
  type DevlabRunRecord,
} from "./devlab.ts";

export function devlabRunsPath(stateDir: string): string {
  return path.join(stateDir, "devlab", "runs.json");
}

export function loadDevlabRuns(stateDir: string): DevlabRunRecord[] {
  const p = devlabRunsPath(stateDir);
  if (!fs.existsSync(p)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function saveDevlabRuns(stateDir: string, runs: DevlabRunRecord[]): void {
  const p = devlabRunsPath(stateDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(runs, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, p);
}

export function upsertDevlabRun(stateDir: string, rec: DevlabRunRecord): DevlabRunRecord[] {
  const runs = loadDevlabRuns(stateDir);
  const idx = runs.findIndex((r) => r.batchId === rec.batchId);
  if (idx >= 0) runs[idx] = rec;
  else runs.push(rec);
  saveDevlabRuns(stateDir, runs);
  return runs;
}

export function devlabWaitStatsPath(stateDir: string): string {
  return path.join(stateDir, "devlab", "wait_stats.json");
}

export function loadWaitStats(stateDir: string): DevlabQueueSample[] {
  const p = devlabWaitStatsPath(stateDir);
  if (!fs.existsSync(p)) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
    return Array.isArray(raw?.samples) ? raw.samples : Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

export function saveWaitStats(stateDir: string, samples: DevlabQueueSample[], meta: Record<string, unknown> = {}): void {
  const p = devlabWaitStatsPath(stateDir);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = `${p}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify({ updatedAt: new Date().toISOString(), count: samples.length, ...meta, samples }, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, p);
}

/**
 * Parse GitHub Actions job objects (`gh api repos/<r>/actions/runs/<id>/jobs`) into `DevlabQueueSample[]`,
 * keeping only real non-skipped Strix GPU jobs (`strix` / `strix-halo` label) with valid `created_at` & `started_at`.
 */
export function extractStrixWaitSamples(jobs: Array<{
  name?: string;
  workflow?: string;
  labels?: string[];
  conclusion?: string | null;
  status?: string;
  runner_name?: string | null;
  created_at?: string;
  started_at?: string;
  completed_at?: string;
}>): DevlabQueueSample[] {
  const out: DevlabQueueSample[] = [];
  for (const j of jobs) {
    if (!j || j.conclusion === "skipped") continue;
    // GitHub Actions sets started_at == created_at on queued or never-picked-up cancelled jobs with empty runner_name!
    if (j.status === "queued") continue;
    if (!j.runner_name || !String(j.runner_name).trim()) continue;
    const labels = (j.labels ?? []).map((s) => String(s).toLowerCase());
    if (!labels.some((l) => l.includes("strix"))) continue;
    if (labels.some((l) => l.includes("windows") || l.includes("win"))) continue;
    if (!j.created_at || !j.started_at) continue;
    const cMs = Date.parse(j.created_at);
    const sMs = Date.parse(j.started_at);
    if (!Number.isFinite(cMs) || !Number.isFinite(sMs) || sMs < cMs) continue;
    const waitMin = Math.round(((sMs - cMs) / 60_000) * 10) / 10;
    const eMs = j.completed_at ? Date.parse(j.completed_at) : NaN;
    const runMin = Number.isFinite(eMs) && eMs >= sMs ? Math.round(((eMs - sMs) / 60_000) * 10) / 10 : undefined;
    out.push({
      jobName: j.name || "strix-job",
      ...(j.workflow ? { workflow: j.workflow } : {}),
      priority: "perf",
      dispatchedAt: j.created_at,
      startedAt: j.started_at,
      ...(j.completed_at ? { completedAt: j.completed_at } : {}),
      waitMin,
      ...(runMin !== undefined ? { runMin } : {}),
      timeOfDayUtc: new Date(cMs).getUTCHours(),
      timeOfDayPt: ptHourOf(cMs),
    });
  }
  return out;
}

export function appendQueueSample(
  stateDir: string,
  batchId: string,
  sample: DevlabQueueSample,
): DevlabRunRecord | undefined {
  const runs = loadDevlabRuns(stateDir);
  const rec = runs.find((r) => r.batchId === batchId);
  if (!rec) return undefined;
  rec.queueSamples = [...(rec.queueSamples ?? []), sample];
  saveDevlabRuns(stateDir, runs);
  return rec;
}

export interface DevlabCleanupActions {
  closePr: { repo: string; prNumber: number; branch: string } | null;
  deleteBranches: Array<{ repo: string; branch: string; trial: string }>;
  keptBranches: string[];
  skippedReason?: string;
}

/**
 * Pure planner combining PR ownership check + HF candidate branch retention into an exact action list.
 * Callers execute `closePr` via `gh pr close <N> --delete-branch` and each `deleteBranches` entry via
 * `scripts/devlab-push-candidate.py delete-branch`.
 */
export function planBatchCleanup(
  cfg: Pick<DevlabConfig, "skillsGithubRepo" | "branchPrefix" | "baselineRepo" | "autoCleanup">,
  runRec: DevlabRunRecord,
  prInfo: DevlabPrInfo,
  authUser: string,
  activeChampionBranches: Iterable<string>,
): DevlabCleanupActions {
  if (!cfg.autoCleanup) {
    return {
      closePr: null,
      deleteBranches: [],
      keptBranches: runRec.trials.map((t) => t.candidateBranch),
      skippedReason: "devlab.autoCleanup=false",
    };
  }
  const prCheck = shouldCleanupPr(prInfo, runRec, authUser, cfg.branchPrefix);
  const brPlan = planBranchCleanup(runRec, activeChampionBranches, cfg.baselineRepo);
  return {
    closePr: prCheck.allowed
      ? { repo: cfg.skillsGithubRepo, prNumber: prInfo.number, branch: prInfo.headRefName }
      : null,
    deleteBranches: brPlan.deleteBranches,
    keptBranches: brPlan.keptBranches,
    ...(prCheck.allowed ? {} : { skippedReason: prCheck.reason }),
  };
}

export interface DevlabReconcileLiveRun {
  runId: number;
  status: string;       // queued | in_progress | completed
  conclusion?: string;
  startedAt?: string;
  runnerName?: string;
  pr?: DevlabPrInfo;
}

export interface DevlabReconcileAction {
  batchId: string;
  action: "noop" | "mark_started" | "start_fallback_and_race" | "needs_ingest" | "cleanup";
  status?: DevlabRunRecord["status"];
  cancelDevlab?: false;
  fallbackTarget?: "local" | "rig3" | "wait_local_slot";
  notifySupervisor?: boolean;
  cleanup?: DevlabCleanupActions;
  reason: string;
}

/**
 * Startup / periodic reconciliation of `runs.json` against live GitHub Actions & PR state.
 * Catches:
 *  - newly started runs (records startedAt + runnerName + waitMin sample);
 *  - QUEUE_TIMEOUT / DEVLAB_POOL_DOWN runs needing cancel + fallback;
 *  - completed runs whose artifacts still need ingestion;
 *  - ingested runs still needing PR close + non-champion HF branch deletion (crash recovery).
 */
export function reconcileDevlabRuns(
  cfg: Pick<DevlabConfig, "skillsGithubRepo" | "branchPrefix" | "baselineRepo" | "autoCleanup" | "pickupDeadlineMin" | "poolDownMin">,
  runs: DevlabRunRecord[],
  liveByRunId: Map<number, DevlabReconcileLiveRun>,
  env: {
    nowMs: number;
    authUser: string;
    repoStrixInProgress: number;
    rig3Free: boolean;
    activeChampionBranches: Iterable<string>;
  },
): DevlabReconcileAction[] {
  const actions: DevlabReconcileAction[] = [];
  for (const r of runs) {
    if (r.status === "cleaned" || r.status === "cancelled" || r.status === "QUEUE_TIMEOUT" || r.status === "DEVLAB_POOL_DOWN") {
      continue;
    }
    const live = r.runId ? liveByRunId.get(r.runId) : undefined;
    if (r.ingestedAt && !r.cleanedAt && live?.pr) {
      const plan = planBatchCleanup(cfg, r, live.pr, env.authUser, env.activeChampionBranches);
      actions.push({
        batchId: r.batchId,
        action: plan.closePr || plan.deleteBranches.length ? "cleanup" : "noop",
        cleanup: plan,
        reason: plan.skippedReason || "ingested run ready for mandatory PR + branch cleanup",
      });
      continue;
    }
    if (live?.status === "completed") {
      actions.push({
        batchId: r.batchId,
        action: "needs_ingest",
        status: "completed",
        reason: `run ${r.runId} completed (${live.conclusion || "done"}); ingest artifacts then cleanup`,
      });
      continue;
    }
    if (live?.status === "in_progress" || live?.runnerName) {
      if (r.status !== "in_progress") {
        actions.push({
          batchId: r.batchId,
          action: "mark_started",
          status: "in_progress",
          reason: `runner ${live.runnerName || "strix"} picked up run ${r.runId}`,
        });
      } else {
        actions.push({ batchId: r.batchId, action: "noop", reason: `run ${r.runId} running` });
      }
      continue;
    }
    // Still queued -> evaluate pick-up deadline & dead-pool rules
    const qh = evaluateQueueHealth(r, env.nowMs, cfg, {
      repoStrixInProgress: env.repoStrixInProgress,
      rig3Free: env.rig3Free,
    });
    if (qh.action === "start_fallback_and_race") {
      actions.push({
        batchId: r.batchId,
        action: "start_fallback_and_race",
        status: qh.status,
        cancelDevlab: false,
        fallbackTarget: qh.fallbackTarget,
        notifySupervisor: qh.notifySupervisor,
        reason: qh.reason,
      });
    } else {
      actions.push({ batchId: r.batchId, action: "noop", reason: qh.reason });
    }
  }
  return actions;
}
