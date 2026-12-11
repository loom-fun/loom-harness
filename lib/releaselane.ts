/**
 * Unified Release Lane (Pipeline Cleanup Phase 1 — 60-min end-to-end SLA, DEV ONLY, NEVER main!).
 *
 * Replaces ad-hoc release watchers, per-candidate run_*.sh scripts, and auto_release_*.py daemons.
 *
 * State machine:
 *   CONFIRMED -> STACKED -> DEV_CHECKS -> CARD -> RELEASED
 *   Any step failure or process crash transitions immediately to FAILED(reason) or INFRA(reason)
 *   and triggers a supervisor alert. Nothing ever waits forever.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type LaneState =
  | "CONFIRMED"
  | "STACKED"
  | "DEV_CHECKS"
  | "CARD"
  | "RELEASED"
  | "FAILED"
  | "INFRA";

export const TERMINAL_STATES = new Set<LaneState>(["RELEASED", "FAILED", "INFRA"]);

export const VALID_TRANSITIONS: Record<LaneState, LaneState[]> = {
  CONFIRMED: ["STACKED", "DEV_CHECKS", "FAILED", "INFRA"],
  STACKED: ["DEV_CHECKS", "FAILED", "INFRA"],
  DEV_CHECKS: ["CARD", "FAILED", "INFRA"],
  CARD: ["RELEASED", "FAILED", "INFRA"],
  RELEASED: [],
  FAILED: ["CONFIRMED"], // explicit manual requeue only
  INFRA: ["CONFIRMED", "DEV_CHECKS", "CARD"], // infra retry
};

/** Default per-state ACTIVE SLA budgets in minutes (calibrated from measured Control x1.5: DEV_CHECKS ~21m*1.5 -> 35m; CARD 75m; cross-lane/GPU lock wait excluded). */
export const DEFAULT_STATE_SLA_MIN: Record<Exclude<LaneState, "RELEASED" | "FAILED" | "INFRA">, number> = {
  CONFIRMED: 5,
  STACKED: 10,
  DEV_CHECKS: 35,
  CARD: 75,
};

export const TOTAL_SLA_MIN = 125;

/** CARD stage queues at 'release' priority (ahead of queued trials/other, never preempting a running session). */
export const CARD_GPU_PRIORITY = "release" as const;

export type ReleaseLaneId = "inkling2" | "qwen38";

export interface LaneProfile {
  lane: ReleaseLaneId;
  workspaceDir: string;
  llamaRef: string;
  gateSteps: string[];
  alertTarget: "supervisor_pane" | "qwen38_md";
  alertFilePath?: string;
  rig3MaxSessionMin: number;
  cardSessionsRequired: number;
}

export const LANE_PROFILES: Record<ReleaseLaneId, LaneProfile> = {
  inkling2: {
    lane: "inkling2",
    workspaceDir: path.join(os.homedir(), "Projects", "loom", "work", "inkling2"),
    llamaRef: "b1394",
    gateSteps: ["func:staging", "gates:staging:full", "determinism:staging:4:5"],
    alertTarget: "supervisor_pane",
    rig3MaxSessionMin: 90,
    cardSessionsRequired: 3,
  },
  qwen38: {
    lane: "qwen38",
    workspaceDir: path.join(os.homedir(), "Projects", "loom", "work", "qwen38flash"),
    llamaRef: "b1371",
    gateSteps: ["func:staging", "gates:staging:full", "determinism:staging:4:5", "correctness:staging:prefix_reuse"],
    alertTarget: "qwen38_md",
    alertFilePath: path.join(os.homedir(), ".claude", "followups", "loom", "devlab-to-qwen38.md"),
    rig3MaxSessionMin: 45, // Qwen rig3 sessions capped <= 45 min via normal loom-pi gpu lock
    cardSessionsRequired: 3,
  },
};

export interface LaneCandidate {
  id: string;
  lane: ReleaseLaneId;
  name: string;
  baseChampion: string;
  pkgDir: string;
  twinDir?: string;
  source: "own" | "lead" | "sweep" | "control";
  /** True for 3-hourly no-op pipeline control runs (stops before HF push!). */
  isControl?: boolean;
  /** Target branch MUST always be "dev"; anything else throws. */
  targetBranch: "dev";
  headlineDeltasPct: Record<string, number>;
  state: LaneState;
  stateEnteredAt: string;
  createdAt: string;
  updatedAt: string;
  activePid?: number;
  /** Cumulative ms spent waiting for ANY GPU lock (own lane or another lane; reported separately, excluded from SLA!). */
  lockWaitMs?: number;
  /** Last timestamp (ms) when GPU lock wait was sampled so daemon accumulates exact wait ms. */
  lastWaitSampleMs?: number;
  /** Active GPU lock wait reason when currently queued in gpu/<dev>/waiters/ (pauses active SLA clock!). */
  waitingForGpuLock?: string;
  /** Deprecated alias kept for compatibility. */
  waitingForOtherLane?: string;
  /** Path to optional smoke-error file; if worker exits non-zero with this file present, report SMOKE_FAIL (not LANE_CRASH!). */
  smokeErrorPath?: string;
  /** Path to structured result JSON (e.g. dev_checks_summary.json): on worker exit, PASS -> clean (ready for next state), FAIL -> FAILED, missing -> INFRA! */
  resultFilePath?: string;
  failureReason?: string;
  hfDevSha?: string;
  siteCheckPass?: boolean;
  slaAlertedStates?: string[];
  history: Array<{ ts: string; from?: LaneState; to: LaneState; note?: string }>;
}

export interface LaneStore {
  version: 1;
  paused: boolean;
  pauseReason?: string;
  currentChampion: {
    name: string;
    hfDevSha: string;
    programsSha256: string;
    commit: string;
  };
  lastControlAt?: string;
  lastControlPass?: boolean;
  candidates: LaneCandidate[];
}

export const DEFAULT_LANE_STATE_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "lane", "state.json",
);

export function createEmptyLaneStore(champ?: LaneStore["currentChampion"]): LaneStore {
  return {
    version: 1,
    paused: false,
    currentChampion: champ ?? {
      name: "B7-b400af9",
      hfDevSha: "2cc3427c939484c912608fcfe880d1a88bf85834",
      programsSha256: "7c4cb27969b1b105f8a1362b0a398c03ef5da7b0cd50a6c5b8261c4320822ef9",
      commit: "b400af9",
    },
    candidates: [],
  };
}

export function loadLaneStore(statePath = DEFAULT_LANE_STATE_PATH): LaneStore {
  if (!fs.existsSync(statePath)) return createEmptyLaneStore();
  return JSON.parse(fs.readFileSync(statePath, "utf-8"));
}

export function saveLaneStore(store: LaneStore, statePath = DEFAULT_LANE_STATE_PATH): void {
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const tmp = `${statePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", "utf-8");
  fs.renameSync(tmp, statePath);
}

/** Enqueue a newly confirmed candidate into the release lane (supports inkling2 & qwen38; hard-refuses main!). */
export function enqueueLaneCandidate(
  store: LaneStore,
  input: {
    lane?: ReleaseLaneId;
    name: string;
    pkgDir: string;
    twinDir?: string;
    source: LaneCandidate["source"];
    targetBranch?: string;
    headlineDeltasPct: Record<string, number>;
    isControl?: boolean;
    nowIso?: string;
  },
): LaneCandidate {
  const branch = input.targetBranch ?? "dev";
  if (branch !== "dev") {
    throw new Error(`REFUSED: release lane targets 'dev' only, never '${branch}'`);
  }
  const lane: ReleaseLaneId = input.lane === "qwen38" ? "qwen38" : "inkling2";
  const existing = store.candidates.find((c) => c.name === input.name && c.lane === lane && !TERMINAL_STATES.has(c.state));
  if (existing) return existing;
  const now = input.nowIso ?? new Date().toISOString();
  const cand: LaneCandidate = {
    id: `lane-${lane}-${input.name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 28)}-${Date.now().toString(36)}`,
    lane,
    name: input.name,
    baseChampion: store.currentChampion.name,
    pkgDir: input.pkgDir,
    ...(input.twinDir ? { twinDir: input.twinDir } : {}),
    source: input.source,
    ...(input.isControl ? { isControl: true } : {}),
    targetBranch: "dev",
    headlineDeltasPct: input.headlineDeltasPct,
    state: "CONFIRMED",
    stateEnteredAt: now,
    createdAt: now,
    updatedAt: now,
    slaAlertedStates: [],
    history: [{ ts: now, to: "CONFIRMED", note: `enqueued (${lane}, llama=${LANE_PROFILES[lane].llamaRef})` }],
  };
  store.candidates.push(cand);
  return cand;
}

/** Route lane alerts cleanly by lane: qwen38 -> devlab-to-qwen38.md, inkling2 -> supervisor pane. */
export function routeLaneAlert(
  lane: ReleaseLaneId,
  message: string,
  opts?: { qwenAlertPath?: string },
): { target: "supervisor_pane" | "qwen38_md"; writtenPath?: string; message: string } {
  const prof = LANE_PROFILES[lane];
  if (prof.alertTarget === "qwen38_md") {
    const outPath = opts?.qwenAlertPath || prof.alertFilePath!;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.appendFileSync(outPath, `- ${new Date().toISOString()} | [release-lane qwen38] ${message}\n`, "utf-8");
    return { target: "qwen38_md", writtenPath: outPath, message };
  }
  return { target: "supervisor_pane", message };
}

/**
 * Deliberate worker replacement API (MUST be called BEFORE terminating the old worker PID):
 * atomically swaps `cand.activePid` to `newPid`, restores `restoreState` if an earlier tick
 * raced to INFRA, clears stale crash failureReason, and records the handoff in history so
 * `auditLaneHealth()` NEVER fires a false LANE_CRASH alert!
 */
export function handoffCandidatePid(
  cand: LaneCandidate,
  newPid: number,
  opts?: { restoreState?: Exclude<LaneState, "RELEASED" | "FAILED" | "INFRA">; reason?: string; nowIso?: string },
): LaneCandidate {
  const now = opts?.nowIso ?? new Date().toISOString();
  const prevPid = cand.activePid;
  if (cand.state === "INFRA" && opts?.restoreState) {
    cand.state = opts.restoreState;
  }
  cand.activePid = newPid;
  cand.failureReason = undefined;
  cand.updatedAt = now;
  cand.history.push({
    ts: now,
    from: cand.state,
    to: cand.state,
    note: `handoff pid ${prevPid ?? "none"} -> ${newPid}${opts?.reason ? ` (${opts.reason})` : ""}`,
  });
  return cand;
}

/** Enforce valid state transitions; immediately sets failureReason on FAILED/INFRA and clears activePid. */
export function transitionCandidate(
  cand: LaneCandidate,
  nextState: LaneState,
  opts?: { note?: string; reason?: string; hfDevSha?: string; siteCheckPass?: boolean; activePid?: number; nowIso?: string },
): LaneCandidate {
  if (!VALID_TRANSITIONS[cand.state].includes(nextState)) {
    throw new Error(`Invalid release lane transition for ${cand.name}: ${cand.state} -> ${nextState}`);
  }
  if (nextState === "RELEASED" && cand.isControl) {
    throw new Error(`REFUSED: pipeline control candidate ${cand.name} MUST stop before HF push (never RELEASED)`);
  }
  if (nextState === "RELEASED" && !opts?.hfDevSha) {
    throw new Error(`REFUSED: transition to RELEASED requires verified hfDevSha`);
  }
  const now = opts?.nowIso ?? new Date().toISOString();
  const prev = cand.state;
  cand.state = nextState;
  cand.stateEnteredAt = now;
  cand.updatedAt = now;
  cand.activePid = opts?.activePid;
  if (nextState === "FAILED" || nextState === "INFRA") {
    cand.failureReason = opts?.reason || opts?.note || `${prev} failed`;
    cand.activePid = undefined;
  } else if (nextState === "RELEASED") {
    cand.hfDevSha = opts?.hfDevSha;
    cand.siteCheckPass = opts?.siteCheckPass ?? true;
    cand.activePid = undefined;
  }
  cand.history.push({ ts: now, from: prev, to: nextState, note: opts?.reason || opts?.note });
  return cand;
}

/**
 * Detect if `pid` is queued in `<gpuRoot>/<gpu>/waiters/*.json` for any GPU (ANY GPU lock wait!). `gpuRoot`: the shared
 * lock root's gpu directory, from $LOOM_GPU_LOCK_ROOT; none: no detection.
 */
export function detectGpuLockWait(
  pid: number | undefined,
  gpuRoot = process.env.LOOM_GPU_LOCK_ROOT,
): string | undefined {
  if (!pid || pid <= 0 || !gpuRoot || !fs.existsSync(gpuRoot)) return undefined;
  for (const dev of fs.readdirSync(gpuRoot)) {
    const wdir = path.join(gpuRoot, dev, "waiters");
    if (!fs.existsSync(wdir)) continue;
    try {
      for (const f of fs.readdirSync(wdir)) {
        if (!f.endsWith(".json")) continue;
        const j = JSON.parse(fs.readFileSync(path.join(wdir, f), "utf-8"));
        if (Number(j?.pid) === pid) {
          return `${dev}:queued(${j.priority || "other"})`;
        }
      }
    } catch {}
  }
  return undefined;
}

/**
 * Evaluate active candidates for:
 *   1. Dead worker PID -> immediate transition to INFRA (never waits forever!),
 *   2. ANY GPU lock wait (own or other lane) -> accumulated into `lockWaitMs`, excluded from SLA!
 *   3. Per-state & total ACTIVE SLA breaches -> returns supervisor alerts (once per state!).
 *   4. Control failure -> pauses the lane and alerts supervisor!
 */
export function auditLaneHealth(
  store: LaneStore,
  nowMs: number,
  isPidAlive: (pid: number) => boolean = (pid) => fs.existsSync(`/proc/${pid}`),
  getLockWait: (pid: number | undefined) => string | undefined = detectGpuLockWait,
): { alerts: string[]; crashedIds: string[]; slaBreachedIds: string[] } {
  const alerts: string[] = [];
  const crashedIds: string[] = [];
  const slaBreachedIds: string[] = [];
  const nowIso = new Date(nowMs).toISOString();

  for (const c of store.candidates) {
    if (TERMINAL_STATES.has(c.state)) continue;

    // 1. Worker PID exited -> read structured resultFilePath FIRST!
    //    - PASS (with non-empty checks & >0s runtime) -> clean completion (clear activePid, NO crash alert!)
    //    - FAIL -> transition to FAILED (exact reason, NOT LANE_CRASH!)
    //    - smokeErrorPath -> SMOKE_FAIL
    //    - No result file -> INFRA + LANE_CRASH!
    if (c.activePid && !isPidAlive(c.activePid)) {
      const prev = c.state;
      const deadPid = c.activePid;
      if (c.resultFilePath && fs.existsSync(c.resultFilePath)) {
        try {
          const res = JSON.parse(fs.readFileSync(c.resultFilePath, "utf-8"));
          const v = String(res?.verdict || "").toUpperCase();
          const sec = Number(res?.total_seconds ?? 0);
          const nExec = typeof res?.executed_checks === "number"
            ? res.executed_checks
            : (res?.checks && typeof res.checks === "object" ? Object.keys(res.checks).length : (res?.site_check === "PASS" ? 1 : 0));
          if (v === "PASS" && sec > 0 && nExec > 0) {
            c.activePid = undefined;
            c.waitingForGpuLock = undefined;
            c.waitingForOtherLane = undefined;
            c.failureReason = undefined;
            c.updatedAt = nowIso;
            c.history.push({ ts: nowIso, from: prev, to: prev, note: `worker PID ${deadPid} exited cleanly: PASS (${nExec} checks, ${sec}s)` });
            continue;
          }
          if (v === "FAIL" || (v === "PASS" && (sec <= 0 || nExec <= 0))) {
            const failDetail = res?.error
              || (Array.isArray(res?.steps) ? res.steps.filter((s: any) => !s.ok).map((s: any) => `${s.name}: ${s.reason}`).join("; ") : "")
              || `verdict=${v} checks=${nExec} seconds=${sec}`;
            transitionCandidate(c, "FAILED", { reason: `step FAILED during ${prev}: ${failDetail.slice(0, 220)}`, nowIso });
            c.waitingForGpuLock = undefined;
            c.waitingForOtherLane = undefined;
            alerts.push(`LANE_FAIL ${c.name}: ${c.failureReason}`);
            continue;
          }
        } catch {}
      }
      const smokeErr = c.smokeErrorPath && fs.existsSync(c.smokeErrorPath)
        ? fs.readFileSync(c.smokeErrorPath, "utf-8").trim().split("\n").filter(Boolean).slice(-1)[0]
        : "";
      const isSmokeFail = Boolean(smokeErr);
      transitionCandidate(c, "INFRA", {
        reason: isSmokeFail ? `SMOKE_FAIL: ${smokeErr.slice(0, 220)}` : `worker PID ${deadPid} crashed/exited unexpectedly during ${prev} (no result file)`,
        nowIso,
      });
      c.waitingForGpuLock = undefined;
      c.waitingForOtherLane = undefined;
      crashedIds.push(c.id);
      if (c.isControl) {
        store.paused = true;
        store.pauseReason = `Pipeline control ${isSmokeFail ? "SMOKE_FAIL" : "crashed"} during ${prev} (PID ${deadPid})`;
        store.lastControlPass = false;
      }
      alerts.push(
        isSmokeFail
          ? `SMOKE_FAIL ${c.name}: ${smokeErr.slice(0, 220)}`
          : `LANE_CRASH ${c.name}: PID died during ${prev} -> INFRA (${c.failureReason})`,
      );
      continue;
    }

    // 2. Track ANY GPU lock wait (own lane OR another lane) separately & exclude from SLA!
    const liveWait = getLockWait(c.activePid) || c.waitingForOtherLane;
    if (liveWait) {
      if (typeof c.lastWaitSampleMs === "number" && nowMs > c.lastWaitSampleMs) {
        c.lockWaitMs = (c.lockWaitMs ?? 0) + (nowMs - c.lastWaitSampleMs);
      }
      c.waitingForGpuLock = liveWait;
      c.lastWaitSampleMs = nowMs;
    } else {
      c.waitingForGpuLock = undefined;
      c.lastWaitSampleMs = undefined;
    }

    // 3. Per-state & total ACTIVE SLA check (excluding ALL GPU lock wait!)
    const budgetMin = DEFAULT_STATE_SLA_MIN[c.state as keyof typeof DEFAULT_STATE_SLA_MIN];
    const waitMs = Math.max(0, c.lockWaitMs ?? 0);
    const isWaiting = Boolean(c.waitingForGpuLock || c.waitingForOtherLane);
    const inStateActiveMin = isWaiting
      ? 0
      : Math.max(0, (nowMs - Date.parse(c.stateEnteredAt) - waitMs) / 60000);
    const totalActiveMin = Math.max(0, (nowMs - Date.parse(c.createdAt) - waitMs) / 60000);
    c.slaAlertedStates = c.slaAlertedStates || [];

    if (!isWaiting && budgetMin && inStateActiveMin > budgetMin && !c.slaAlertedStates.includes(c.state)) {
      c.slaAlertedStates.push(c.state);
      slaBreachedIds.push(c.id);
      alerts.push(`LANE_SLA_BREACH ${c.name}: active state ${c.state} elapsed ${inStateActiveMin.toFixed(1)}m > ${budgetMin}m budget (lockWait=${(waitMs / 60000).toFixed(1)}m excluded)`);
    }
    if (!isWaiting && totalActiveMin > TOTAL_SLA_MIN && !c.slaAlertedStates.includes("TOTAL_SLA")) {
      c.slaAlertedStates.push("TOTAL_SLA");
      if (!slaBreachedIds.includes(c.id)) slaBreachedIds.push(c.id);
      alerts.push(`LANE_TOTAL_SLA_BREACH ${c.name}: active total ${totalActiveMin.toFixed(1)}m > ${TOTAL_SLA_MIN}m SLA in ${c.state} (lockWait=${(waitMs / 60000).toFixed(1)}m excluded)`);
    }
  }

  return { alerts, crashedIds, slaBreachedIds };
}

/** Check whether the 3-hourly no-op pipeline control is due. */
export function isPipelineControlDue(store: LaneStore, nowMs: number, intervalHours = 3): boolean {
  if (!store.lastControlAt) return true;
  return (nowMs - Date.parse(store.lastControlAt)) >= intervalHours * 3600 * 1000;
}

/**
 * Orphan-GPU hygiene guard before starting a local release-lane server:
 * Refuses to launch if another `loom-serve` is still alive OR DRM GTT exceeds `maxIdleGttGib` (default 5 GiB).
 */
export function checkLocalGpuCleanForLane(opts: {
  activeLoomServePids: number[];
  drmGttUsedGib: number;
  maxIdleGttGib?: number;
}): { ok: boolean; reason?: string } {
  const maxGtt = opts.maxIdleGttGib ?? 5.0;
  if (opts.activeLoomServePids.length > 0) {
    return {
      ok: false,
      reason: `orphan loom-serve PID(s) still alive: [${opts.activeLoomServePids.join(", ")}] (GTT=${opts.drmGttUsedGib.toFixed(2)} GiB)`,
    };
  }
  if (opts.drmGttUsedGib > maxGtt) {
    return {
      ok: false,
      reason: `local GPU not clean: DRM GTT used ${opts.drmGttUsedGib.toFixed(2)} GiB > ${maxGtt} GiB idle ceiling`,
    };
  }
  return { ok: true };
}

/** Render a crisp one-screen status table for `node scripts/release-lane.mjs status`. */
export function renderLaneStatusTable(store: LaneStore, nowMs = Date.now()): string {
  const lines = [
    `RELEASE LANE (champion=${store.currentChampion.name} hf_dev=${store.currentChampion.hfDevSha.slice(0, 12)} paused=${store.paused}${store.pauseReason ? ` [${store.pauseReason}]` : ""})`,
    `control: last=${store.lastControlAt || "never"} pass=${store.lastControlPass ?? "n/a"} | SLA=${TOTAL_SLA_MIN}m active (CARD:${DEFAULT_STATE_SLA_MIN.CARD}m, cross-lane wait excluded) | lanes: inkling2(b1394) qwen38(b1371,<=45m)`,
    "",
    "Lane     | Candidate                      | State      | Src  | Act/Tot/Wait | Top Gain       | Detail",
    "---------+--------------------------------+------------+------+--------------+----------------+------------------------------------",
  ];
  for (const c of store.candidates.slice(-15)) {
    const waitMin = Math.max(0, (c.lockWaitMs ?? 0) / 60000);
    const stMin = TERMINAL_STATES.has(c.state)
      ? Math.max(0, (Date.parse(c.updatedAt) - Date.parse(c.stateEnteredAt)) / 60000)
      : Math.max(0, (nowMs - Date.parse(c.stateEnteredAt)) / 60000 - waitMin);
    const totMin = TERMINAL_STATES.has(c.state)
      ? Math.max(0, (Date.parse(c.updatedAt) - Date.parse(c.createdAt)) / 60000)
      : Math.max(0, (nowMs - Date.parse(c.createdAt)) / 60000 - waitMin);
    const topGain = Object.entries(c.headlineDeltasPct || {})
      .sort((a, b) => b[1] - a[1])[0];
    const gainStr = topGain ? `${topGain[0]} ${topGain[1] >= 0 ? "+" : ""}${topGain[1].toFixed(1)}%` : (c.isControl ? "control" : "—");
    const detail = c.hfDevSha
      ? `dev@${c.hfDevSha.slice(0, 12)} site=${c.siteCheckPass ? "PASS" : "FAIL"}`
      : ((c.waitingForGpuLock || c.waitingForOtherLane) ? `wait(${c.waitingForGpuLock || c.waitingForOtherLane})` : (c.failureReason || (c.activePid ? `pid=${c.activePid}` : "ready")));
    lines.push(
      `${(c.lane || "inkling2").padEnd(8)} | ${c.name.slice(0, 30).padEnd(30)} | ${c.state.padEnd(10)} | ${c.source.padEnd(4)} | ${`${stMin.toFixed(0)}/${totMin.toFixed(0)}/${waitMin.toFixed(0)}m`.padEnd(12)} | ${gainStr.slice(0, 14).padEnd(14)} | ${detail.slice(0, 36)}`,
    );
  }
  if (store.candidates.length === 0) {
    lines.push("(no candidates in lane yet)");
  }
  return lines.join("\n");
}
