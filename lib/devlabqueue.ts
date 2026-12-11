/**
 * Shared multi-workspace DevLab submission queue (`pending_queue.jsonl`): the lanes of devlab.lanes (their classes, caps,
 * closed doors and model cards) under the single shared window cap and the single shared rate-limit-safe poller.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type DevlabConfig, type DevlabLaneCfg, defaultDevlabDevice, devlabLaneRole } from "./config.ts";
import { assertImmutableShaPin } from "./devlab.ts";
import { DEVLAB_CLASS_RANK, type DevlabJobClass } from "./devlabcampaign.ts";
import { validateCandidateEvidenceLadder, type CandidateEvidenceLadder } from "./evidenceladder.ts";

/** A lane name of devlab.lanes. */
export type DevlabLane = string;
/** A device name of devlab.devices. */
export type DevlabDevice = string;

export interface DevlabQueueEntry {
  id: string;
  lane: DevlabLane;
  device?: DevlabDevice;
  jobClass: DevlabJobClass;
  kind: "abba" | "gates" | "profile" | "correctness" | "kbench";
  /** For `kind === "correctness"`, which P01/P11 correctness checks to run on DevLab. */
  suite?: "prefix_reuse" | "self_consistency" | "strict_numeric" | "all";
  /** For `kind === "kbench"`, target kernel name and matched shapes for isolated microbench. */
  kbench?: { kernelName: string; shapes: string[] };
  /** The 4-step evidence ladder (required for abba on lanes with evidenceLadder). */
  evidence?: CandidateEvidenceLadder;
  amdahlGainPct?: number;
  card: string;         // immutable 40-char SHA: owner/repo@<40-hex>
  baseCard?: string;    // required for abba, immutable 40-char SHA
  sdk: string;
  source: "own" | "lead" | "sweep";
  label: string;
  steps?: string[];
  modelCard?: string;   // parent model repo (defaults per lane)
  status: "pending" | "dispatched" | "cancelled";
  submittedAt: string;
  dispatchedBatchId?: string;
  /** Optional explicit dispatch rank (lower runs first within same jobClass & lane). */
  priorityRank?: number;
}

export const DEFAULT_SHARED_QUEUE_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "pending_queue.jsonl",
);

/** Why `label` belongs to one of the lane's closed families, else undefined. */
export function closedDoorReason(label: string, lane: Pick<DevlabLaneCfg, "closedDoors"> | undefined): string | undefined {
  const s = String(label || "").trim();
  for (const d of lane?.closedDoors ?? []) {
    if (new RegExp(d.pattern, "i").test(s)) return d.reason;
  }
  return undefined;
}

/** A submitted device name or alias as its devlab.devices name; none given: the default device (undefined: none configured). */
export function normalizeDevlabDevice(raw: string | undefined, devices: DevlabConfig["devices"]): DevlabDevice | undefined {
  const names = Object.keys(devices);
  if (!raw) return defaultDevlabDevice(devices);
  const s = String(raw).trim().toLowerCase();
  const hit = names.find((n) => n.toLowerCase() === s || devices[n].aliases.some((a) => a.toLowerCase() === s));
  if (hit) return hit;
  throw new Error(names.length
    ? `unsupported --device "${raw}" (expected ${names.map((n) => [n, ...devices[n].aliases].join(" / ")).join(", or ")})`
    : `unsupported --device "${raw}": no DevLab devices configured (devlab.devices in loom-distro.json)`);
}

/** Validate and normalize a queue submission against its lane's config (classes, closed doors, ladder) and 40-char SHAs. */
export function validateQueueSubmission(input: {
  lane: string;
  device?: string;
  jobClass: string;
  kind: string;
  suite?: string;
  kernelName?: string;
  shapes?: string[];
  evidence?: CandidateEvidenceLadder;
  requireEvidenceLadder?: boolean;
  card: string;
  baseCard?: string;
  sdk?: string;
  source?: string;
  label: string;
  steps?: string[];
  modelCard?: string;
}, devlab: Pick<DevlabConfig, "lanes" | "devices">): DevlabQueueEntry {
  const names = Object.keys(devlab.lanes);
  if (!names.length) throw new Error("no DevLab lanes configured: set devlab.lanes in loom-distro.json");
  const lane: DevlabLane = input.lane;
  const lc = devlab.lanes[lane];
  if (!lc) throw new Error(`unsupported DevLab lane "${input.lane}" (expected ${names.map((n) => `"${n}"`).join(", ")})`);
  const device = normalizeDevlabDevice(input.device, devlab.devices);
  const defaultDevice = defaultDevlabDevice(devlab.devices);
  const jobClass = input.jobClass as DevlabJobClass;
  if (!(jobClass in DEVLAB_CLASS_RANK)) {
    throw new Error(`unsupported jobClass "${input.jobClass}" (expected P0, P1, P2, or P3)`);
  }
  if (lc.classes.length && !lc.classes.includes(jobClass)) {
    throw new Error(`${lane} lane is limited to ${lc.classes.join("/")} (got ${jobClass})`);
  }
  const kind = input.kind as DevlabQueueEntry["kind"];
  if (kind !== "abba" && kind !== "gates" && kind !== "profile" && kind !== "correctness" && kind !== "kbench") {
    throw new Error(`unsupported kind "${input.kind}" (expected abba, gates, profile, correctness, or kbench)`);
  }
  const suiteRaw = input.suite as DevlabQueueEntry["suite"] | undefined;
  if (kind === "correctness" && suiteRaw && !["prefix_reuse", "self_consistency", "strict_numeric", "all"].includes(suiteRaw)) {
    throw new Error(`unsupported correctness suite "${suiteRaw}"`);
  }
  if (kind === "kbench") {
    if (!input.kernelName?.trim()) throw new Error("kbench jobs require --kernel <kernel_name>");
    if (!Array.isArray(input.shapes) || input.shapes.length === 0) throw new Error("kbench jobs require --shapes <s1,s2,...>");
    if (!input.baseCard) throw new Error("kbench jobs require --base <owner/repo@40-hex-sha> for matched-shape comparison");
  }
  assertImmutableShaPin(input.card, `${lane} candidate`);
  if (kind === "abba" || kind === "kbench") {
    if (!input.baseCard) throw new Error(`${kind} jobs require --base <owner/repo@40-hex-sha>`);
    assertImmutableShaPin(input.baseCard, `${lane} base`);
  } else if (input.baseCard) {
    assertImmutableShaPin(input.baseCard, `${lane} base`);
  }
  const label = String(input.label || "").trim().replace(/[^a-zA-Z0-9._-]/g, "-");
  if (!label) throw new Error("--label is required");
  const closedWhy = closedDoorReason(label, lc);
  if (closedWhy) throw new Error(`CLOSED_DOOR_FAMILY: refusing to enqueue "${label}" — ${closedWhy}`);
  const isCal = /(?:^|[-_])aa[-_]/i.test(label);
  const enforceLadder = input.requireEvidenceLadder ?? (lc.evidenceLadder && kind === "abba" && !isCal);
  let amdahlGainPct: number | undefined;
  if (enforceLadder) {
    const evRes = validateCandidateEvidenceLadder(input.evidence);
    if (!evRes.ok) {
      throw new Error(`EVIDENCE_LADDER_REJECTED (${label}): ${evRes.errors.join("; ")}`);
    }
    amdahlGainPct = evRes.amdahlGainPct;
  }
  const rawSrc = String(input.source || "own").toLowerCase();
  const source: "own" | "lead" | "sweep" = rawSrc === "lead" || rawSrc === "sweep" ? rawSrc : "own";
  const now = new Date().toISOString();
  const rawModelCard = input.modelCard || lc.modelCard || (input.baseCard || input.card).split("@")[0];
  // A dev-only repo has no main branch (404 on the bare repo): pin the model card to @<40-hex-sha> from baseCard/card
  // so devlab_perf.sh fetches llm_config.json.
  const cardSha = (input.baseCard || input.card).split("@")[1];
  const resolvedModelCard = lc.pinModelCard
    ? (rawModelCard.includes("@") ? rawModelCard : (cardSha ? `${rawModelCard}@${cardSha}` : (input.baseCard || input.card)))
    : rawModelCard;
  const otherDevice = device !== undefined && device !== defaultDevice;
  const id = `${lane}-${otherDevice ? `${device}-` : ""}${jobClass.toLowerCase()}-${label}-${Date.now().toString(36)}`;
  return {
    id,
    lane,
    ...(device !== undefined && (otherDevice || lc.tagDevice) ? { device } : {}),
    jobClass,
    kind,
    ...(kind === "correctness" ? { suite: suiteRaw || "all" } : {}),
    ...(kind === "kbench" ? { kbench: { kernelName: input.kernelName!.trim(), shapes: input.shapes! } } : {}),
    ...(input.evidence ? { evidence: input.evidence } : {}),
    ...(amdahlGainPct !== undefined ? { amdahlGainPct } : {}),
    card: input.card,
    ...(input.baseCard ? { baseCard: input.baseCard } : {}),
    sdk: input.sdk || "0.3.0",
    source,
    label,
    ...(input.steps?.length ? { steps: input.steps } : {}),
    modelCard: resolvedModelCard,
    status: "pending",
    submittedAt: now,
  };
}

/** Append a validated entry, refusing a closed family or a full lane (its maxPending / maxKbenchPending P1/P2 caps). */
export function enqueueDevlabItem(
  entry: DevlabQueueEntry,
  queuePath = DEFAULT_SHARED_QUEUE_PATH,
  lane?: Pick<DevlabLaneCfg, "closedDoors" | "maxPending" | "maxKbenchPending">,
): DevlabQueueEntry {
  const closedWhy = closedDoorReason(entry.label, lane);
  if (closedWhy) throw new Error(`CLOSED_DOOR_FAMILY: refusing to enqueue "${entry.label}" — ${closedWhy}`);
  if (lane && (entry.jobClass === "P1" || entry.jobClass === "P2") && (lane.maxPending > 0 || lane.maxKbenchPending > 0)) {
    const pending = loadDevlabQueue(queuePath).filter(
      (e) => e.status === "pending" && e.lane === entry.lane && (e.jobClass === "P1" || e.jobClass === "P2"),
    );
    if (entry.kind === "kbench") {
      const kbCount = pending.filter((e) => e.kind === "kbench").length;
      if (lane.maxKbenchPending > 0 && kbCount >= lane.maxKbenchPending) {
        throw new Error(`QUEUE_CAP_REACHED: ${entry.lane} pending kbench queue is at cap (${kbCount}/${lane.maxKbenchPending})`);
      }
    } else {
      const nonKbCount = pending.filter((e) => e.kind !== "kbench").length;
      if (lane.maxPending > 0 && nonKbCount >= lane.maxPending) {
        throw new Error(`QUEUE_CAP_REACHED: ${entry.lane} pending P1/P2 queue is at cap (${nonKbCount}/${lane.maxPending})`);
      }
    }
  }
  fs.mkdirSync(path.dirname(queuePath), { recursive: true });
  fs.appendFileSync(queuePath, JSON.stringify(entry) + "\n", "utf-8");
  return entry;
}

export function loadDevlabQueue(queuePath = DEFAULT_SHARED_QUEUE_PATH): DevlabQueueEntry[] {
  if (!fs.existsSync(queuePath)) return [];
  const byId = new Map<string, DevlabQueueEntry>();
  for (const line of fs.readFileSync(queuePath, "utf-8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as DevlabQueueEntry;
      if (obj?.id) byId.set(obj.id, obj);
    } catch {}
  }
  return [...byId.values()];
}

export function markQueueItemsDispatched(
  ids: string[],
  batchId: string,
  queuePath = DEFAULT_SHARED_QUEUE_PATH,
): void {
  const all = loadDevlabQueue(queuePath);
  const idSet = new Set(ids);
  for (const e of all) {
    if (idSet.has(e.id)) {
      e.status = "dispatched";
      e.dispatchedBatchId = batchId;
      fs.appendFileSync(queuePath, JSON.stringify(e) + "\n", "utf-8");
    }
  }
}

/**
 * Sort pending entries strictly by priority:
 *  1) Job class rank (P0 > P1 > P2 > P3),
 *  2) Within same class: primary lanes ahead of the others,
 *  3) priorityRank, then FIFO by submittedAt.
 */
export function sortPendingQueue(entries: DevlabQueueEntry[], lanes: DevlabConfig["lanes"] = {}): DevlabQueueEntry[] {
  const late = (e: DevlabQueueEntry) => (devlabLaneRole(lanes, e.lane) === "primary" ? 0 : 1);
  return entries
    .filter((e) => e.status === "pending")
    .sort((a, b) => {
      const dc = DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass];
      if (dc !== 0) return dc;
      const dl = late(a) - late(b);
      if (dl !== 0) return dl;
      const ar = typeof a.priorityRank === "number" ? a.priorityRank : Number.POSITIVE_INFINITY;
      const br = typeof b.priorityRank === "number" ? b.priorityRank : Number.POSITIVE_INFINITY;
      if (ar !== br) return ar - br;
      return Date.parse(a.submittedAt) - Date.parse(b.submittedAt);
    });
}
