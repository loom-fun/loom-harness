/**
 * DevLab Always-Full Campaign Policy (P0 > P1 > P2 > P3), Refill Planner, and
 * Morning Report Generator with E7 self-discovery vs lead-fed per-GPU-hour breakdown.
 */
import { type DevlabConfig, type DevlabLaneCfg, defaultDevlabDevice, defaultDevlabLane, devlabLaneRole } from "./config.ts";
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
  /** A devlab.lanes name; none: the first primary lane. */
  lane?: string;
  /** A devlab.devices name; none: the default device. */
  device?: string;
  kind?: string;
  card?: string;       // must be 40-char SHA pinned before dispatch
  baseCard?: string;   // must be 40-char SHA pinned before dispatch
  label?: string;
}

/** Reserved DevLab running job floor for the shared lanes whenever they have pending work (fair-share rule). */
export function reservedSharedSlotsForWindow(win: "overnight" | "morning" | "rush"): number {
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

/** A shared or priority lane's job rank within its class: its labelRank substrings, then gates > profile > the rest. */
function laneJobScore(item: DevlabPendingItem, lane: DevlabLaneCfg | undefined): number {
  const lbl = String(item.label || item.id || "").toLowerCase();
  for (const [sub, score] of Object.entries(lane?.labelRank ?? {}).sort((a, b) => b[1] - a[1])) {
    if (lbl.includes(sub.toLowerCase())) return score;
  }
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

/** One PR's worth of jobs: one class, lane and device. */
export interface DevlabBatch {
  jobClass: DevlabJobClass;
  lane?: string;
  device?: string;
  items: DevlabPendingItem[];
}

/**
 * Always-full refill planner (called every 3-5 min by the shared poller).
 * Computes remaining headroom under the active PT window cap (with pool-2 ceiling & courtesy backoff),
 * selects highest-priority eligible items strictly in P0 -> P1 -> P2 -> P3 order,
 * and groups them into PR batches of <= 3 jobs per PR.
 */
export function planRefillBatches(
  cfg: Pick<DevlabConfig, "poolSize" | "overnightCaps" | "morningCaps" | "rushCaps" | "maxJobsPerPr"> & Partial<Pick<DevlabConfig, "lanes" | "devices">>,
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
  sharedActiveJobs: number;
  sharedReservedSlots: number;
  slotsToFill: number;
  batches: DevlabBatch[];
  deferredIds: string[];
} {
  const policy = diversionPolicy || loadDiversionPolicy();
  const caps = effectiveDevlabCaps(cfg, nowMs, foreignStrixQueued);
  const allowed = allowedClassesInWindow(caps.window);
  const capCheck = canDispatchDevlab(activeRuns, 1, caps.maxRunningJobs, caps.maxQueuedJobs);
  const lanes = cfg.lanes ?? {};
  const role = (lane: string | undefined) => devlabLaneRole(lanes, lane);
  const homeLane = defaultDevlabLane(lanes);
  const sharedReserved = reservedSharedSlotsForWindow(caps.window);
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

  let sharedRunning = 0, sharedQueued = 0, sharedActive = 0;
  let primRunning = 0, primQueued = 0, primActive = 0;
  for (const r of activeRuns.filter(isActiveRun)) {
    const isShared = role(r.workspace) === "shared";
    const rj = runLiveRunning(r);
    const qj = runLiveQueued(r);
    const aj = runJobCount(r);
    if (isShared) { sharedRunning += rj; sharedQueued += qj; sharedActive += aj; }
    else { primRunning += rj; primQueued += qj; primActive += aj; }
  }

  const freeQueueSlots = Math.max(0, caps.maxQueuedJobs - capCheck.queuedJobs);
  const freeTotalSlots = Math.max(0, caps.maxRunningJobs + Math.max(0, caps.maxQueuedJobs - caps.maxRunningJobs) - capCheck.activeJobs);
  const slotsToFill = Math.min(freeQueueSlots, Math.max(freeTotalSlots, caps.maxRunningJobs - capCheck.runningJobs));

  const sharedHasPending = pending.some((x) => role(x.lane) === "shared") || sharedQueued > 0;
  const primHasPending = pending.some((x) => role(x.lane) !== "shared") || primQueued > 0;
  const bothLanesHaveWork = sharedHasPending && primHasPending;

  // Symmetric fair-share hold-back (counts JOBS, never PRs!); "prim" counts every lane that is not shared:
  //  - Hold back primary non-P0 when shared work is queued with 0 live running jobs OR the rest is already at halfCap while both have work.
  //  - Hold back shared non-P0 when the rest has pending/queued work AND (shared already >= halfCap OR (shared >= reserved && the rest running < halfCap))!
  const holdBackPrimNonP0 =
    (sharedQueued > 0 && sharedRunning === 0)
    || (bothLanesHaveWork && primActive >= halfCap);
  const holdBackSharedNonP0 =
    bothLanesHaveWork
    && (sharedActive >= halfCap || (sharedRunning >= sharedReserved && primRunning < halfCap));

  const eligible: DevlabPendingItem[] = [];
  const deferredIds: string[] = [];
  for (const item of pending) {
    const r = role(item.lane);
    const isShared = r === "shared";
    const isPrio = r === "priority";
    const isP0 = item.jobClass === "P0";
    if (!isLaneDevlabAllowed(r, { jobClass: item.jobClass, kind: item.kind, label: item.label }, policy)) {
      deferredIds.push(item.id);
      continue;
    }
    if (!allowed.has(item.jobClass)) {
      deferredIds.push(item.id);
      continue;
    }
    if (!isShared && !isPrio && !isP0 && holdBackPrimNonP0) {
      deferredIds.push(item.id);
      continue;
    }
    if (isShared && !isP0 && holdBackSharedNonP0 && !policy.sharedFullShare) {
      deferredIds.push(item.id);
      continue;
    }
    eligible.push(item);
  }

  // 1. P0 strictly first: priority lanes' P0, then primary P0 ahead of shared P0.
  const score = (x: DevlabPendingItem) => laneJobScore(x, x.lane ? lanes[x.lane] : undefined);
  const prioP0 = eligible.filter((x) => role(x.lane) === "priority" && x.jobClass === "P0");
  const primP0 = eligible.filter((x) => role(x.lane) === "primary" && x.jobClass === "P0");
  const sharedP0 = eligible.filter((x) => role(x.lane) === "shared" && x.jobClass === "P0");
  const rest = eligible.filter((x) => x.jobClass !== "P0");
  const prioPool = rest
    .filter((x) => role(x.lane) === "priority")
    .sort((a, b) => (DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass]) || (score(b) - score(a)));
  const sharedPool = rest
    .filter((x) => role(x.lane) === "shared")
    .sort((a, b) => (DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass]) || (score(b) - score(a)));
  const primPool = rest
    .filter((x) => role(x.lane) === "primary")
    .sort((a, b) => DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass]);

  const picked: DevlabPendingItem[] = [];
  let rem = Math.max(0, slotsToFill);
  let qCur = sharedActive;
  let iCur = primActive;
  const laneCap = (policy.sharedFullShare || policy.priorityFull)
    ? caps.maxRunningJobs
    : (bothLanesHaveWork ? halfCap : caps.maxRunningJobs);

  while (rem > 0 && prioP0.length > 0) {
    picked.push(prioP0.shift()!);
    rem -= 1;
  }
  while (rem > 0 && primP0.length > 0) {
    picked.push(primP0.shift()!);
    iCur += 1;
    rem -= 1;
  }
  while (rem > 0 && sharedP0.length > 0) {
    picked.push(sharedP0.shift()!);
    qCur += 1;
    rem -= 1;
  }

  // 1b. Priority lanes take the remaining slots first.
  while (rem > 0 && prioPool.length > 0) {
    picked.push(prioPool.shift()!);
    rem -= 1;
  }

  // 2. Guarantee the shared lanes their reserved floor (2 overnight, 1 morning) whenever they have pending jobs & room!
  let sharedNeed = Math.max(0, Math.min(sharedReserved, laneCap) - qCur);
  while (rem > 0 && sharedNeed > 0 && sharedPool.length > 0) {
    picked.push(sharedPool.shift()!);
    qCur += 1;
    rem -= 1;
    sharedNeed -= 1;
  }

  // 3. Symmetric round-robin across remaining CAL/P1/P2/P3 respecting per-lane JOB cap (4+4 overnight, 3+3 morning)!
  let turnPrim = iCur <= qCur;
  for (const cls of ["CAL", "P1", "P2", "P3"] as const) {
    const qC = sharedPool.filter((x) => x.jobClass === cls);
    const iC = primPool.filter((x) => x.jobClass === cls);
    while (rem > 0 && ((qC.length > 0 && qCur < laneCap) || (iC.length > 0 && iCur < laneCap))) {
      const canI = iC.length > 0 && iCur < laneCap;
      const canQ = qC.length > 0 && qCur < laneCap;
      if (turnPrim && canI) {
        picked.push(iC.shift()!);
        iCur += 1;
        rem -= 1;
      } else if (!turnPrim && canQ) {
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
      turnPrim = !turnPrim;
    }
  }

  const maxPerPr = Math.min(3, Math.max(1, cfg.maxJobsPerPr || 3));
  const batches: DevlabBatch[] = [];
  const devices = cfg.devices ?? {};
  const defaultDevice = defaultDevlabDevice(devices);
  for (const item of picked) {
    const lane = item.lane ?? homeLane;
    const device = item.device ?? defaultDevice;
    const last = batches[batches.length - 1];
    if (last && last.jobClass === item.jobClass && last.lane === lane && (last.device ?? defaultDevice) === device && last.items.length < maxPerPr) {
      last.items.push(item);
    } else {
      const tag = device !== undefined && (device !== defaultDevice || (lane !== undefined && lanes[lane]?.tagDevice));
      batches.push({ jobClass: item.jobClass, ...(lane !== undefined ? { lane } : {}), ...(tag ? { device } : {}), items: [item] });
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
    sharedActiveJobs: sharedActive,
    sharedReservedSlots: sharedReserved,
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
  /** The lane named in the branch or title (longest name first), else the first primary lane. */
  lane?: string;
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
  lanes: DevlabConfig["lanes"] = {},
): OrphanOpenPr[] {
  const out: OrphanOpenPr[] = [];
  const byLength = Object.keys(lanes).sort((a, b) => b.length - a.length);
  for (const pr of openPrs) {
    if (!pr.headRefName.startsWith("exp/loom-distro-")) continue;
    if (pr.runCount > 0) continue;
    const createdMs = Date.parse(pr.createdAt);
    if (!Number.isFinite(createdMs)) continue;
    const ageMin = Math.floor((nowMs - createdMs) / 60_000);
    if (ageMin < minAgeMin) continue;
    const lane = byLength.find((n) => pr.headRefName.includes(n) || pr.title.toLowerCase().includes(n.toLowerCase())) ?? defaultDevlabLane(lanes);
    const mergeable = pr.mergeable || "UNKNOWN";
    const mergeStateStatus = pr.mergeStateStatus || "UNKNOWN";
    const reason = mergeable === "CONFLICTING" || mergeStateStatus === "DIRTY"
      ? `ORPHAN_NO_RUN_30M (${ageMin}m old, 0 workflow runs, mergeable=${mergeable}/${mergeStateStatus} — conflict vs origin/main prevented GitHub Actions trigger)`
      : `ORPHAN_NO_RUN_30M (${ageMin}m old, 0 workflow runs, mergeable=${mergeable}/${mergeStateStatus})`;
    out.push({ number: pr.number, headRefName: pr.headRefName, title: pr.title, ...(lane !== undefined ? { lane } : {}), ageMin, mergeable, mergeStateStatus, reason });
  }
  return out;
}

export { devlabCapWindowPt };
