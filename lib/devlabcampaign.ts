/**
 * DevLab Always-Full Campaign Policy (P0 > P1 > P2 > P3), Refill Planner, and
 * Morning Report Generator with E7 self-discovery vs lead-fed per-GPU-hour breakdown.
 */
import type { DevlabConfig } from "./config.ts";
import { canDispatchDevlab, devlabCapWindowPt, effectiveDevlabCaps, type DevlabRunRecord } from "./devlab.ts";
import { isLaneDevlabAllowed, loadDiversionPolicy, type DiversionPolicy } from "./lanediversion.ts";

export type DevlabJobClass = "P0" | "CAL" | "P1" | "P2" | "P3";

export const DEVLAB_CLASS_RANK: Record<DevlabJobClass, number> = {
  P0: 5,  // Correctness-critical: per-fix gates, stack gates, bisect prefixes, timing-free sweep parts (any window!)
  CAL: 4, // A/A noise calibration & standing controls (dispatches ahead of normal P1/P2 perf screens!)
  P1: 3,  // Perf screen: paired ABBA vs 40-char SHA base, >=3 pairs (Neon's candidates first; overnight + morning)
  P2: 2,  // Filler: knob sweeps, 64k/128k/200k long-context benches, noisy repeats, A3 16.5k repro (overnight + morning)
  P3: 1,  // Nightly: 01:00 PT full timing-free sweep of pinned HF dev + main SHAs
};

export interface DevlabPendingItem {
  id: string;
  jobClass: DevlabJobClass;
  source?: "own" | "lead" | "sweep";
  lane?: "inkling2" | "qwen38" | "qwen4";
  device?: "strix" | "r9700";
  kind?: string;
  card?: string;       // must be 40-char SHA pinned before dispatch
  baseCard?: string;   // must be 40-char SHA pinned before dispatch
  label?: string;
}

/** Reserved DevLab running job floor for qwen38 whenever qwen38 has pending work (fair-share rule). */
export function reservedQwenSlotsForWindow(win: "overnight" | "morning" | "rush"): number {
  if (win === "overnight") return 2; // guaranteed floor of 2 (cap 4+4 when both lanes active)
  if (win === "morning") return 1;   // guaranteed floor of 1 (cap 3+3 when both lanes active)
  return 0;                          // rush: P0 only!
}

/** Per-lane fair-share JOB cap when BOTH lanes have pending/queued work (counts JOBS, not PRs!). */
export function halfWindowCapForLane(
  win: "overnight" | "morning" | "rush",
  maxRunningJobs: number,
): number {
  if (win === "rush") return 0; // rush: P0 only
  return Math.max(1, Math.floor(maxRunningJobs / 2)); // overnight 4 of 8; morning 3 of 6
}

/** Highest-value Qwen jobs first: base-profile-hal > qwen-aa-cal-* > default-sampling-gates. */
function qwenPriorityScore(item: DevlabPendingItem): number {
  const lbl = String(item.label || item.id || "").toLowerCase();
  if (lbl.includes("base-profile-hal")) return 30;
  if (lbl.includes("qwen-aa-cal")) return 25;
  if (lbl.includes("default-sampling-gates")) return 20;
  if (item.kind === "gates") return 15;
  if (item.kind === "profile") return 10;
  return 5;
}

/**
 * Determine which job classes are eligible to dispatch in the current PT window:
 *  - Overnight (18:00-07:00 PT): cap 18/22, P0/P1/P2/P3 all allowed
 *  - Morning   (07:00-12:00 PT): cap 8/10,  P0/P1/P2 allowed
 *  - Rush      (12:00-18:00 PT): cap 3/4,   P0 ONLY (P1/P2 deferred to 18:00 PT)
 */
export function allowedClassesInWindow(win: "overnight" | "morning" | "rush"): Set<DevlabJobClass> {
  if (win === "rush") return new Set(["P0"]);
  if (win === "morning") return new Set(["P0", "CAL", "P1", "P2"]);
  return new Set(["P0", "CAL", "P1", "P2", "P3"]);
}

/**
 * Always-full refill planner (called every 3-5 min by the shared poller).
 * Computes remaining headroom under the active PT window cap (with pool-2 ceiling & courtesy backoff),
 * selects highest-priority eligible items strictly in P0 -> P1 -> P2 -> P3 order,
 * and groups them into PR batches of <= 3 jobs per PR.
 */
export function planRefillBatches(
  cfg: Pick<DevlabConfig, "poolSize" | "overnightCaps" | "morningCaps" | "rushCaps" | "maxJobsPerPr">,
  activeRuns: DevlabRunRecord[],
  pending: DevlabPendingItem[],
  nowMs: number,
  foreignStrixQueued = 0,
  diversionPolicy?: DiversionPolicy,
): {
  window: "overnight" | "morning" | "rush";
  caps: { maxRunningJobs: number; maxQueuedJobs: number; poolCeiling: number; courtesyBackoff: number };
  runningJobs: number;
  queuedJobs: number;
  qwenActiveJobs: number;
  qwenReservedSlots: number;
  slotsToFill: number;
  batches: Array<{ jobClass: DevlabJobClass; lane: "inkling2" | "qwen38" | "qwen4"; device?: "strix" | "r9700"; items: DevlabPendingItem[] }>;
  deferredIds: string[];
} {
  const policy = diversionPolicy || loadDiversionPolicy();
  const caps = effectiveDevlabCaps(cfg, nowMs, foreignStrixQueued);
  const allowed = allowedClassesInWindow(caps.window);
  const capCheck = canDispatchDevlab(activeRuns, 1, caps.maxRunningJobs, caps.maxQueuedJobs);
  const qwenReservedSlots = reservedQwenSlotsForWindow(caps.window);
  const halfCap = halfWindowCapForLane(caps.window, caps.maxRunningJobs);

  const isActiveRun = (r: DevlabRunRecord) =>
    !["completed", "cleaned", "cancelled", "QUEUE_TIMEOUT", "DEVLAB_POOL_DOWN"].includes(r.status);
  const runJobCount = (r: DevlabRunRecord) => {
    const hasLive = typeof r.liveRunningJobs === "number" || typeof r.liveQueuedJobs === "number";
    return hasLive
      ? Math.max(0, r.liveRunningJobs ?? 0) + Math.max(0, r.liveQueuedJobs ?? 0)
      : Math.max(0, r.jobCount || 1);
  };
  const runLiveRunning = (r: DevlabRunRecord) =>
    typeof r.liveRunningJobs === "number"
      ? Math.max(0, r.liveRunningJobs)
      : (r.status === "in_progress" ? Math.max(0, r.jobCount || 1) : 0);
  const runLiveQueued = (r: DevlabRunRecord) =>
    typeof r.liveQueuedJobs === "number"
      ? Math.max(0, r.liveQueuedJobs)
      : (r.status === "queued" ? Math.max(0, r.jobCount || 1) : 0);

  let qwenRunningJobs = 0, qwenQueuedJobs = 0, qwenActiveJobs = 0;
  let inkRunningJobs = 0, inkQueuedJobs = 0, inkActiveJobs = 0;
  for (const r of activeRuns.filter(isActiveRun)) {
    const isQ = r.workspace === "qwen38";
    const rj = runLiveRunning(r);
    const qj = runLiveQueued(r);
    const aj = runJobCount(r);
    if (isQ) { qwenRunningJobs += rj; qwenQueuedJobs += qj; qwenActiveJobs += aj; }
    else { inkRunningJobs += rj; inkQueuedJobs += qj; inkActiveJobs += aj; }
  }

  const freeQueueSlots = Math.max(0, caps.maxQueuedJobs - capCheck.queuedJobs);
  const freeTotalSlots = Math.max(0, caps.maxRunningJobs + Math.max(0, caps.maxQueuedJobs - caps.maxRunningJobs) - capCheck.activeJobs);
  const slotsToFill = Math.min(freeQueueSlots, Math.max(freeTotalSlots, caps.maxRunningJobs - capCheck.runningJobs));

  const qwenHasPending = pending.some((x) => x.lane === "qwen38") || qwenQueuedJobs > 0;
  const inkHasPending = pending.some((x) => (x.lane || "inkling2") !== "qwen38") || inkQueuedJobs > 0;
  const bothLanesHaveWork = qwenHasPending && inkHasPending;

  // Symmetric fair-share hold-back (counts JOBS, never PRs!):
  //  - Hold back Inkling non-P0 when qwen38 is queued with 0 live running jobs OR Inkling is already at halfCap while both lanes have work.
  //  - Hold back Qwen38 non-P0 when Inkling has pending/queued work AND (qwen38 already >= halfCap OR (qwen38 >= qwenReservedSlots && Inkling running < halfCap))!
  const holdBackInkNonP0 =
    (qwenQueuedJobs > 0 && qwenRunningJobs === 0)
    || (bothLanesHaveWork && inkActiveJobs >= halfCap);
  const holdBackQwenNonP0 =
    bothLanesHaveWork
    && (qwenActiveJobs >= halfCap || (qwenRunningJobs >= qwenReservedSlots && inkRunningJobs < halfCap));

  const eligible: DevlabPendingItem[] = [];
  const deferredIds: string[] = [];
  for (const item of pending) {
    const lane: "inkling2" | "qwen38" | "qwen4" = item.lane === "qwen4" ? "qwen4" : (item.lane === "qwen38" ? "qwen38" : "inkling2");
    const isQ38 = lane === "qwen38";
    const isQ4 = lane === "qwen4";
    const isP0 = item.jobClass === "P0";
    if (!isLaneDevlabAllowed(lane, { jobClass: item.jobClass, kind: item.kind, label: item.label }, policy)) {
      deferredIds.push(item.id);
      continue;
    }
    if (!allowed.has(item.jobClass)) {
      deferredIds.push(item.id);
      continue;
    }
    if (!isQ38 && !isQ4 && !isP0 && holdBackInkNonP0) {
      deferredIds.push(item.id);
      continue;
    }
    if (isQ38 && !isP0 && holdBackQwenNonP0 && !policy.qwen38FullDevlabShare) {
      deferredIds.push(item.id);
      continue;
    }
    eligible.push(item);
  }

  // 1. P0 strictly first (qwen4 P0 first under qwen4_full_priority, else Inkling P0 ahead of Qwen P0)!
  const qwen4P0 = eligible.filter((x) => x.lane === "qwen4" && x.jobClass === "P0");
  const inkP0 = eligible.filter((x) => (x.lane || "inkling2") === "inkling2" && x.jobClass === "P0");
  const qwenP0 = eligible.filter((x) => x.lane === "qwen38" && x.jobClass === "P0");
  const rest = eligible.filter((x) => x.jobClass !== "P0");
  const qwen4Pool = rest
    .filter((x) => x.lane === "qwen4")
    .sort((a, b) => (DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass]) || (qwenPriorityScore(b) - qwenPriorityScore(a)));
  const qwenPool = rest
    .filter((x) => x.lane === "qwen38")
    .sort((a, b) => (DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass]) || (qwenPriorityScore(b) - qwenPriorityScore(a)));
  const inkPool = rest
    .filter((x) => (x.lane || "inkling2") === "inkling2")
    .sort((a, b) => DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass]);

  const picked: DevlabPendingItem[] = [];
  let rem = Math.max(0, slotsToFill);
  let qCur = qwenActiveJobs;
  let iCur = inkActiveJobs;
  const laneCap = (policy.qwen38FullDevlabShare || policy.qwen4FullPriority || policy.mode === "qwen4_full_priority")
    ? caps.maxRunningJobs
    : (bothLanesHaveWork ? halfCap : caps.maxRunningJobs);

  while (rem > 0 && qwen4P0.length > 0) {
    picked.push(qwen4P0.shift()!);
    rem -= 1;
  }
  while (rem > 0 && inkP0.length > 0) {
    picked.push(inkP0.shift()!);
    iCur += 1;
    rem -= 1;
  }
  while (rem > 0 && qwenP0.length > 0) {
    picked.push(qwenP0.shift()!);
    qCur += 1;
    rem -= 1;
  }

  // 1b. Under qwen4_full_priority (or whenever qwen4 has work), give qwen4 full priority on remaining slots!
  while (rem > 0 && qwen4Pool.length > 0) {
    picked.push(qwen4Pool.shift()!);
    rem -= 1;
  }

  // 2. Guarantee qwen38 its reserved floor (2 overnight, 1 morning) whenever qwen38 has pending jobs & room!
  let qwenNeed = Math.max(0, Math.min(qwenReservedSlots, laneCap) - qCur);
  while (rem > 0 && qwenNeed > 0 && qwenPool.length > 0) {
    picked.push(qwenPool.shift()!);
    qCur += 1;
    rem -= 1;
    qwenNeed -= 1;
  }

  // 3. Symmetric round-robin across remaining CAL/P1/P2/P3 respecting per-lane JOB cap (4+4 overnight, 3+3 morning)!
  let turnInk = iCur <= qCur;
  for (const cls of ["CAL", "P1", "P2", "P3"] as const) {
    const qC = qwenPool.filter((x) => x.jobClass === cls);
    const iC = inkPool.filter((x) => x.jobClass === cls);
    while (rem > 0 && ((qC.length > 0 && qCur < laneCap) || (iC.length > 0 && iCur < laneCap))) {
      const canI = iC.length > 0 && iCur < laneCap;
      const canQ = qC.length > 0 && qCur < laneCap;
      if (turnInk && canI) {
        picked.push(iC.shift()!);
        iCur += 1;
        rem -= 1;
      } else if (!turnInk && canQ) {
        picked.push(qC.shift()!);
        qCur += 1;
        rem -= 1;
      } else if (canI) {
        picked.push(iC.shift()!);
        iCur += 1;
        rem -= 1;
      } else if (canQ) {
        picked.push(qC.shift()!);
        qCur += 1;
        rem -= 1;
      } else {
        break;
      }
      turnInk = !turnInk;
    }
  }

  const maxPerPr = Math.min(3, Math.max(1, cfg.maxJobsPerPr || 3));
  const batches: Array<{ jobClass: DevlabJobClass; lane: "inkling2" | "qwen38" | "qwen4"; device?: "strix" | "r9700"; items: DevlabPendingItem[] }> = [];
  for (const item of picked) {
    const lane: "inkling2" | "qwen38" | "qwen4" = item.lane === "qwen4" ? "qwen4" : (item.lane === "qwen38" ? "qwen38" : "inkling2");
    const device: "strix" | "r9700" = item.device === "r9700" ? "r9700" : "strix";
    const last = batches[batches.length - 1];
    if (last && last.jobClass === item.jobClass && last.lane === lane && (last.device || "strix") === device && last.items.length < maxPerPr) {
      last.items.push(item);
    } else {
      batches.push({ jobClass: item.jobClass, lane, ...(device !== "strix" || lane === "qwen4" ? { device } : {}), items: [item] });
    }
  }
  return {
    window: caps.window,
    caps: {
      maxRunningJobs: caps.maxRunningJobs,
      maxQueuedJobs: caps.maxQueuedJobs,
      poolCeiling: caps.poolCeiling,
      courtesyBackoff: caps.courtesyBackoff,
    },
    runningJobs: capCheck.runningJobs,
    queuedJobs: capCheck.queuedJobs,
    qwenActiveJobs,
    qwenReservedSlots,
    slotsToFill: picked.length,
    batches,
    deferredIds,
  };
}

export interface SourceE7Row {
  source: "own" | "lead" | "sweep" | "other";
  candidates: number;
  screenPassers: number;
  tradeCandidates: number;
  rig3Confirms: number;
  keptWins: number;
  devlabHours: number;
  rig3Hours: number;
  passersPerDevlabHr: number;
  keptPerDevlabHr: number;
  keptPerRig3Hr: number;
}

export interface OvernightReportInput {
  generatedAtIso: string;
  windowLabel: string;
  capsSummary: string;
  jobsSent: number;
  jobsFinished: number;
  waitP50Min: number;
  waitP90Min: number;
  apiCallsUsedLastHour: number;
  apiBudgetPerHour: number;
  records: Array<{
    source?: string;
    screenPassed?: boolean;
    trade?: boolean;
    rig3Confirmed?: boolean;
    kept?: boolean;
    devlabHours?: number;
    rig3Hours?: number;
  }>;
  notes?: string[];
}

/** Compute E7 self-discovery vs lead-fed efficiency metrics (passers, trades & kept wins per DevLab-hr and per rig3-hr). */
export function computeE7BySource(records: OvernightReportInput["records"]): SourceE7Row[] {
  const buckets = new Map<"own" | "lead" | "sweep" | "other", SourceE7Row>();
  for (const key of ["own", "lead", "sweep", "other"] as const) {
    buckets.set(key, {
      source: key, candidates: 0, screenPassers: 0, tradeCandidates: 0, rig3Confirms: 0, keptWins: 0,
      devlabHours: 0, rig3Hours: 0, passersPerDevlabHr: 0, keptPerDevlabHr: 0, keptPerRig3Hr: 0,
    });
  }
  for (const r of records) {
    const raw = String(r.source || "other").toLowerCase();
    const key: "own" | "lead" | "sweep" | "other" = raw === "own" || raw === "lead" || raw === "sweep" ? raw : "other";
    const row = buckets.get(key)!;
    row.candidates += 1;
    if (r.screenPassed) row.screenPassers += 1;
    if (r.trade) row.tradeCandidates += 1;
    if (r.rig3Confirmed) row.rig3Confirms += 1;
    if (r.kept) row.keptWins += 1;
    row.devlabHours += Math.max(0, r.devlabHours ?? 0);
    row.rig3Hours += Math.max(0, r.rig3Hours ?? 0);
  }
  const round2 = (x: number) => Math.round(x * 100) / 100;
  return [...buckets.values()].map((row) => ({
    ...row,
    devlabHours: round2(row.devlabHours),
    rig3Hours: round2(row.rig3Hours),
    passersPerDevlabHr: row.devlabHours > 0 ? round2(row.screenPassers / row.devlabHours) : 0,
    keptPerDevlabHr: row.devlabHours > 0 ? round2(row.keptWins / row.devlabHours) : 0,
    keptPerRig3Hr: row.rig3Hours > 0 ? round2(row.keptWins / row.rig3Hours) : 0,
  }));
}

/** Render the 07:00 PT / hourly overnight campaign markdown report (including TRADE count & E7 source breakdown). */
export function renderOvernightReport(inp: OvernightReportInput): string {
  const rows = computeE7BySource(inp.records);
  const totPass = rows.reduce((a, r) => a + r.screenPassers, 0);
  const totTrade = rows.reduce((a, r) => a + r.tradeCandidates, 0);
  const totConf = rows.reduce((a, r) => a + r.rig3Confirms, 0);
  const totKept = rows.reduce((a, r) => a + r.keptWins, 0);
  const lines = [
    `# DevLab Overnight Perf Campaign Report (${inp.generatedAtIso})`,
    "",
    `- **Window & Caps:** ${inp.windowLabel} — ${inp.capsSummary}`,
    `- **Throughput:** sent=${inp.jobsSent}, finished=${inp.jobsFinished}, wait p50=${inp.waitP50Min}m / p90=${inp.waitP90Min}m`,
    `- **Funnel:** screen passers=${totPass}, TRADE (rebuild for Neon)=${totTrade}, rig3 confirms=${totConf}, kept=${totKept}`,
    `- **GitHub API Budget:** ${inp.apiCallsUsedLastHour}/${inp.apiBudgetPerHour} calls/hr`,
    "",
    "## E7 Self-Discovery vs Lead-Fed Breakdown (per DevLab-hr & per rig3-hr)",
    "",
    "| Source | Candidates | Screen Passers | TRADE | rig3 Confirms | Kept Wins | DevLab-hrs | rig3-hrs | Passers / DevLab-hr | Kept / DevLab-hr | Kept / rig3-hr |",
    "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...rows.map((r) => `| \`${r.source}\` | ${r.candidates} | ${r.screenPassers} | ${r.tradeCandidates} | ${r.rig3Confirms} | ${r.keptWins} | ${r.devlabHours.toFixed(2)} | ${r.rig3Hours.toFixed(2)} | ${r.passersPerDevlabHr.toFixed(2)} | ${r.keptPerDevlabHr.toFixed(2)} | ${r.keptPerRig3Hr.toFixed(2)} |`),
    "",
  ];
  if (inp.notes?.length) {
    lines.push("## Notes", ...inp.notes.map((n) => `- ${n}`), "");
  }
  return lines.join("\n");
}

/** One-line hourly heartbeat for the campaign report. */
export function formatHourlyHeartbeatLine(inp: {
  tsPt: string;
  sent: number;
  finished: number;
  waitP50Min: number;
  passers: number;
  apiCallsLastHour: number;
}): string {
  return `- ${inp.tsPt} PT: sent=${inp.sent}, finished=${inp.finished}, wait_p50=${inp.waitP50Min}m, screen_passers=${inp.passers}, api_calls_1h=${inp.apiCallsLastHour}`;
}

export interface OpenPrSummary {
  number: number;
  headRefName: string;
  title: string;
  createdAt: string;
  mergeable?: string;
  mergeStateStatus?: string;
  runCount: number;
}

export interface OrphanOpenPr {
  number: number;
  headRefName: string;
  title: string;
  lane: "inkling2" | "qwen38" | "qwen4";
  ageMin: number;
  mergeable: string;
  mergeStateStatus: string;
  reason: string;
}

/** Flag any open harness PR with zero workflow runs after `minAgeMin` (default 30 min). */
export function findOrphanOpenPrs(
  openPrs: OpenPrSummary[],
  nowMs: number,
  minAgeMin = 30,
): OrphanOpenPr[] {
  const out: OrphanOpenPr[] = [];
  for (const pr of openPrs) {
    if (!pr.headRefName.startsWith("exp/loom-distro-")) continue;
    if (pr.runCount > 0) continue;
    const createdMs = Date.parse(pr.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    const ageMin = Math.floor((nowMs - createdMs) / 60_000);
    if (ageMin < minAgeMin) continue;
    const lane: "inkling2" | "qwen38" | "qwen4" =
      pr.headRefName.includes("qwen4") || pr.title.toLowerCase().includes("qwen4")
        ? "qwen4"
        : (pr.headRefName.includes("qwen38") || pr.title.toLowerCase().includes("qwen38") ? "qwen38" : "inkling2");
    const mergeable = pr.mergeable || "UNKNOWN";
    const mergeStateStatus = pr.mergeStateStatus || "UNKNOWN";
    const reason = mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY"
      ? `ORPHAN_NO_RUN_30M (${ageMin}m old, 0 workflow runs, mergeable=${mergeable}/${mergeStateStatus} — conflict vs origin/main prevented GitHub Actions trigger)`
      : `ORPHAN_NO_RUN_30M (${ageMin}m old, 0 workflow runs, mergeable=${mergeable}/${mergeStateStatus})`;
    out.push({ number: pr.number, headRefName: pr.headRefName, title: pr.title, lane, ageMin, mergeable, mergeStateStatus, reason });
  }
  return out;
}

export { devlabCapWindowPt };
