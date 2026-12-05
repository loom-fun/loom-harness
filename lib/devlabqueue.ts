/**
 * Shared multi-workspace DevLab submission queue (`pending_queue.jsonl`) supporting `inkling2`
 * (P0..P3) and `qwen38` (capped strictly at P1/P2, below Inkling P0) under the single shared
 * window cap and single shared rate-limit-safe poller.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { assertImmutableShaPin } from "./devlab.ts";
import { DEVLAB_CLASS_RANK, type DevlabJobClass } from "./devlabcampaign.ts";
import { validateCandidateEvidenceLadder, type CandidateEvidenceLadder } from "./evidenceladder.ts";

export type DevlabLane = "inkling2" | "qwen38" | "qwen4";
export type DevlabDevice = "strix" | "r9700";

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
  /** Mandatory 4-step evidence ladder for Inkling end-to-end A/B submissions. */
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

export const MAX_INKLING_PENDING_QUEUE = 30;
export const MAX_INKLING_KBENCH_PENDING_QUEUE = 60;

const CLOSED_DOOR_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /b3[-_]?mega|pfcap8192|pf8192|prefill[_-]?capacity[_-]?8192/i, reason: "closed family (prefill_capacity=8192 hits TARGET/059 xrows_arg [98304]>[1,81920] & 64G fixed-pool OOM)" },
  { re: /forktrim/i, reason: "closed family (b2-prefix-forktrim REJECT on rig3)" },
  { re: /^s(?:08|09|10|11|12|13)[_-]/i, reason: "superseded standalone S08-S13 variant already absorbed in A2R5" },
];

/** Returns a human-readable rejection reason if an Inkling candidate belongs to a closed-door family, else undefined. */
export function closedDoorFamilyReason(label: string): string | undefined {
  const s = String(label || "").trim();
  for (const p of CLOSED_DOOR_PATTERNS) {
    if (p.re.test(s)) return p.reason;
  }
  return undefined;
}

export const LANE_DEFAULT_MODEL_CARD: Record<DevlabLane, string> = {
  inkling2: "loom-fun/unsloth-Inkling-2-Mini-loom",
  qwen38: "loom-fun/unsloth-Qwen3.8-Flash-Next-loom",
  // No default: the candidate card's own repo (pinned below).
  qwen4: "",
};

export function normalizeDevlabDevice(raw?: string): DevlabDevice {
  const s = String(raw || "strix").trim().toLowerCase();
  if (s === "strix" || s === "strix-halo" || s === "gfx1151") return "strix";
  if (s === "r9700" || s === "radeon-r9700" || s === "gfx1201") return "r9700";
  throw new Error(`unsupported --device "${raw}" (expected "strix" or "r9700" / "gfx1201")`);
}

/** Validate and normalize a queue submission across lanes (enforcing qwen38 <= P1/P2 and 40-char SHAs). */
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
}): DevlabQueueEntry {
  const lane = input.lane as DevlabLane;
  if (lane !== "inkling2" && lane !== "qwen38" && lane !== "qwen4") {
    throw new Error(`unsupported DevLab lane "${input.lane}" (expected "inkling2", "qwen38", or "qwen4")`);
  }
  const device = normalizeDevlabDevice(input.device);
  const jobClass = input.jobClass as DevlabJobClass;
  if (!(jobClass in DEVLAB_CLASS_RANK)) {
    throw new Error(`unsupported jobClass "${input.jobClass}" (expected P0, P1, P2, or P3)`);
  }
  if (lane === "qwen38" && jobClass !== "P1" && jobClass !== "P2") {
    throw new Error(`qwen38 lane is strictly capped at P1/P2 (got ${jobClass}; Inkling P0 always preempts)`);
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
  if (lane === "inkling2") {
    const closedWhy = closedDoorFamilyReason(label);
    if (closedWhy) {
      throw new Error(`CLOSED_DOOR_FAMILY: refusing to enqueue "${label}" — ${closedWhy}`);
    }
  }
  const isCal = /(?:^|[-_])aa[-_]/i.test(label);
  const enforceLadder = input.requireEvidenceLadder ?? (lane === "inkling2" && kind === "abba" && !isCal);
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
  const rawModelCard = input.modelCard || LANE_DEFAULT_MODEL_CARD[lane] || (input.baseCard || input.card).split("@")[0];
  // Dev-only repos (like the qwen4 card) have NO main branch (404 on bare repo!);
  // pin modelCard to @<40-hex-sha> from baseCard/card so devlab_perf.sh fetches llm_config.json cleanly!
  const cardSha = (input.baseCard || input.card).split("@")[1];
  const resolvedModelCard = lane === "qwen4"
    ? (rawModelCard.includes("@") ? rawModelCard : (cardSha ? `${rawModelCard}@${cardSha}` : (input.baseCard || input.card)))
    : rawModelCard;
  const id = `${lane}-${device !== "strix" ? `${device}-` : ""}${jobClass.toLowerCase()}-${label}-${Date.now().toString(36)}`;
  return {
    id,
    lane,
    ...(device !== "strix" || lane === "qwen4" ? { device } : {}),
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

export function enqueueDevlabItem(
  entry: DevlabQueueEntry,
  queuePath = DEFAULT_SHARED_QUEUE_PATH,
  maxInklingPending = MAX_INKLING_PENDING_QUEUE,
  maxInklingKbenchPending = MAX_INKLING_KBENCH_PENDING_QUEUE,
): DevlabQueueEntry {
  if (entry.lane === "inkling2") {
    const closedWhy = closedDoorFamilyReason(entry.label);
    if (closedWhy) {
      throw new Error(`CLOSED_DOOR_FAMILY: refusing to enqueue "${entry.label}" — ${closedWhy}`);
    }
    if (entry.jobClass === "P1" || entry.jobClass === "P2") {
      const pendingInk = loadDevlabQueue(queuePath).filter(
        (e) => e.status === "pending" && e.lane === "inkling2" && (e.jobClass === "P1" || e.jobClass === "P2"),
      );
      if (entry.kind === "kbench") {
        const kbCount = pendingInk.filter((e) => e.kind === "kbench").length;
        if (maxInklingKbenchPending > 0 && kbCount >= maxInklingKbenchPending) {
          throw new Error(`QUEUE_CAP_REACHED: inkling2 pending kbench queue is at cap (${kbCount}/${maxInklingKbenchPending})`);
        }
      } else {
        const nonKbCount = pendingInk.filter((e) => e.kind !== "kbench").length;
        if (maxInklingPending > 0 && nonKbCount >= maxInklingPending) {
          throw new Error(`QUEUE_CAP_REACHED: inkling2 pending P1/P2 queue is at cap (${nonKbCount}/${maxInklingPending})`);
        }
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
 *  2) Within same class: inkling2 ahead of qwen38,
 *  3) FIFO by submittedAt.
 */
export function sortPendingQueue(entries: DevlabQueueEntry[]): DevlabQueueEntry[] {
  return entries
    .filter((e) => e.status === "pending")
    .sort((a, b) => {
      const dc = DEVLAB_CLASS_RANK[b.jobClass] - DEVLAB_CLASS_RANK[a.jobClass];
      if (dc !== 0) return dc;
      if (a.lane !== b.lane) return a.lane === "inkling2" ? -1 : 1;
      const ar = typeof a.priorityRank === "number" ? a.priorityRank : Number.POSITIVE_INFINITY;
      const br = typeof b.priorityRank === "number" ? b.priorityRank : Number.POSITIVE_INFINITY;
      if (ar !== br) return ar - br;
      return Date.parse(a.submittedAt) - Date.parse(b.submittedAt);
    });
}
