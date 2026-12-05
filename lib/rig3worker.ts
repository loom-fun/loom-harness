/**
 * Pure selection & claim logic for the `rig3` continuous work daemon:
 *  1. Stage-2 confirms of DevLab screen passers ALWAYS come FIRST.
 *  2. When `rig3` is free and no confirm is pending, pick the highest expected-gain Tier-1 Neon
 *     candidate from `screen_queue.json` that has NOT started on DevLab and has NOT been run on rig3.
 *  3. Counts as screen + confirm; caller skips/cancels any unstarted DevLab job for that candidate.
 */
import * as fs from "node:fs";
import type { DevlabRunRecord } from "./devlab.ts";
import type { DevlabQueueEntry } from "./devlabqueue.ts";

export interface Rig3ConfirmItem {
  id: string;
  name: string;
  pkgDir: string;
  focus?: string;
  source?: "own" | "lead" | "sweep";
  devlabBatchId?: string;
  devlabGainNote?: string;
  status: "pending" | "done" | "failed";
}

export interface ScreenQueueCandidate {
  tier?: number;
  name: string;
  pkg_dir?: string;
  focus?: string;
  expected_gain?: string;
  programs_sha256?: string;
  status?: string;
  source?: "own" | "lead" | "sweep";
}

export function slugifyCandidate(name: string): string {
  return String(name || "").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase().slice(0, 48);
}

/** Extract max positive +X% expected gain number from Neon's `expected_gain` text. */
export function parseExpectedGainScore(text?: string): number {
  const s = String(text || "");
  let best = 0;
  for (const m of s.matchAll(/\+(\d+(?:\.\d+)?)\s*%/g)) {
    const v = Number.parseFloat(m[1]);
    if (Number.isFinite(v) && v > best) best = v;
  }
  return best;
}

/**
 * Pick the next job for `rig3`:
 *  - Returns `{ kind: "confirm", item }` if any Stage-2 confirm is pending;
 *  - Else returns `{ kind: "direct_tier1", candidate, cancelPendingIds, cancelQueuedBatchIds }` for the
 *    highest expected-gain Tier-1 (`ready_gpu_verified`) candidate not already started/completed on DevLab or rig3;
 *  - Else `{ kind: "idle" }`.
 */
export function selectNextRig3Work(opts: {
  confirms: Rig3ConfirmItem[];
  screenCandidates: ScreenQueueCandidate[];
  baseProgramsSha256?: string;
  completedRig3Names: Set<string>;
  devlabRuns: DevlabRunRecord[];
  pendingQueue: DevlabQueueEntry[];
}):
  | { kind: "confirm"; item: Rig3ConfirmItem }
  | {
      kind: "direct_tier1";
      candidate: ScreenQueueCandidate;
      gainScorePct: number;
      skipPendingIds: string[];
      queuedDevlabBatches: Array<{ batchId: string; runId?: number; jobCount: number }>;
    }
  | { kind: "idle"; reason: string } {
  // 1. Stage-2 confirms ALWAYS come first! Deduplicate append-only JSONL by id (last-write-wins so done items never replay!).
  const confirmById = new Map<string, Rig3ConfirmItem>();
  for (const c of opts.confirms) {
    if (c?.id) confirmById.set(c.id, c);
  }
  const nextConfirm = [...confirmById.values()].find((c) => c.status === "pending" && c.pkgDir);
  if (nextConfirm) {
    return { kind: "confirm", item: nextConfirm };
  }

  // Build set of trial labels already STARTED or COMPLETED on DevLab (never duplicate active/finished DevLab work!)
  const startedOrDoneTrials = new Set<string>();
  const queuedByTrial = new Map<string, Array<{ batchId: string; runId?: number; jobCount: number }>>();
  for (const r of opts.devlabRuns) {
    const isStartedOrDone = ["in_progress", "completed", "cleaned"].includes(r.status);
    const isQueued = r.status === "queued";
    for (const t of r.trials ?? []) {
      const slug = slugifyCandidate(t.trial);
      if (isStartedOrDone) startedOrDoneTrials.add(slug);
      else if (isQueued) {
        const arr = queuedByTrial.get(slug) ?? [];
        arr.push({ batchId: r.batchId, runId: r.runId, jobCount: r.jobCount });
        queuedByTrial.set(slug, arr);
      }
    }
  }

  // 2. Pick highest expected-gain Tier-1 ready_gpu_verified candidate not started/done on DevLab or rig3
  const eligible = opts.screenCandidates
    .filter((c) => {
      if ((c.tier ?? 9) !== 1 || c.status !== "ready_gpu_verified") return false;
      if (!c.name || !c.pkg_dir) return false;
      if (opts.baseProgramsSha256 && c.programs_sha256 === opts.baseProgramsSha256) return false;
      const slug = slugifyCandidate(c.name);
      if (opts.completedRig3Names.has(c.name) || opts.completedRig3Names.has(slug)) return false;
      if (startedOrDoneTrials.has(slug)) return false;
      return true;
    })
    .map((c) => ({ c, score: parseExpectedGainScore(c.expected_gain) }))
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aOwn = a.c.source === "own" ? 0 : 1;
      const bOwn = b.c.source === "own" ? 0 : 1;
      if (aOwn !== bOwn) return aOwn - bOwn;
      return a.c.name.localeCompare(b.c.name);
    });

  if (eligible.length === 0) {
    return { kind: "idle", reason: "no pending Stage-2 confirms or unstarted Tier-1 candidates" };
  }

  const pick = eligible[0];
  const slug = slugifyCandidate(pick.c.name);
  const skipPendingIds = opts.pendingQueue
    .filter((p) => p.status === "pending" && slugifyCandidate(p.label) === slug)
    .map((p) => p.id);
  const queuedDevlabBatches = queuedByTrial.get(slug) ?? [];

  return {
    kind: "direct_tier1",
    candidate: pick.c,
    gainScorePct: pick.score,
    skipPendingIds,
    queuedDevlabBatches,
  };
}

export function loadJsonlFile<T>(p: string): T[] {
  if (!fs.existsSync(p)) return [];
  const out: T[] = [];
  for (const ln of fs.readFileSync(p, "utf-8").split("\n")) {
    const s = ln.trim();
    if (!s) continue;
    try { out.push(JSON.parse(s) as T); } catch {}
  }
  return out;
}
