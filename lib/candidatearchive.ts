/**
 * Permanent Candidate Archive, Parked-With-A-Reason Registry, and Automatic CPU Rebase-on-Champion.
 *
 * User 2026-12-03 08:40 PT policy ("make sure the work isn't necessarily discarded; rebuild as necessary"):
 *  1. Nothing built is thrown away: every dropped, stale-base, or closed candidate goes into
 *     `candidate_archive.json` with full metadata (label, commit, env, worktree branch, programs_sha256,
 *     HF card, verdicts, evidence). Git branches & HF candidate commits stay (cleanup deletes ONLY
 *     pure duplicates of an already-archived commit).
 *  2. "Closed door" means PARKED WITH A REASON (`parked.json` with `reason` + machine-checkable
 *     `unparkCondition`). When a base changes or a blocker is fixed (e.g., 262,144 index.assume cap
 *     widened or 8192-capacity kernel limit lifted), parked items are automatically re-evaluated and
 *     queued for REBASE + REBUILD onto the new base (not rewritten).
 *  3. When a new champion lands, queued candidates on old bases get an automatic CPU rebase-and-rebuild
 *     job instead of being dropped; only rebase conflicts are routed to the owning agent.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const DEFAULT_ARCHIVE_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "candidate_archive.json",
);
export const DEFAULT_PARKED_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "parked.json",
);

export type ArchiveStatus = "active" | "archived_stale" | "parked" | "superseded" | "confirmed" | "rejected";

export interface ArchivedCandidate {
  label: string;
  commit?: string;
  baseCommit?: string;
  env?: Record<string, string>;
  worktreeBranch?: string;
  programsSha256?: string;
  hfCard?: string;
  pkgDir?: string;
  owner?: string;
  expectedGain?: string;
  status: ArchiveStatus;
  reason?: string;
  verdicts: Array<{ source: string; verdict: string; ts?: string; deltas?: Record<string, unknown> }>;
  evidence: Record<string, unknown>;
  archivedAt: string;
}

export interface UnparkCondition {
  type: "blocker_fixed" | "context_cap_widened" | "base_changed" | "manual";
  blockerId?: string;
  minPositions?: number;
  prevBaseCommit?: string;
  description: string;
}

export interface ParkedCandidate {
  label: string;
  commit?: string;
  baseCommit?: string;
  worktreeBranch?: string;
  env?: Record<string, string>;
  programsSha256?: string;
  owner?: string;
  reason: string;
  unparkCondition: UnparkCondition;
  parkedAt: string;
  unparkedAt?: string;
}

export interface SystemCapabilities {
  championCommit: string;
  maxContextPositions: number;
  resolvedBlockers: string[];
}

export interface RebaseRebuildJob {
  label: string;
  oldBaseCommit: string;
  newBaseCommit: string;
  worktreeBranch?: string;
  commit?: string;
  env?: Record<string, string>;
  owner?: string;
  source: "stale_queue" | "unparked";
  unparkReason?: string;
  action: "cpu_rebase_rebuild" | "route_to_owner_no_branch";
}

export function loadCandidateArchive(archivePath = DEFAULT_ARCHIVE_PATH): { version: 1; updatedAt: string; candidates: Record<string, ArchivedCandidate> } {
  if (fs.existsSync(archivePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(archivePath, "utf-8"));
      if (parsed && typeof parsed.candidates === "object") return parsed;
    } catch {}
  }
  return { version: 1, updatedAt: new Date().toISOString(), candidates: {} };
}

export function saveCandidateArchive(
  doc: { version: 1; updatedAt: string; candidates: Record<string, ArchivedCandidate> },
  archivePath = DEFAULT_ARCHIVE_PATH,
): void {
  fs.mkdirSync(path.dirname(archivePath), { recursive: true });
  doc.updatedAt = new Date().toISOString();
  const tmp = `${archivePath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, archivePath);
}

export function loadParkedRegistry(parkedPath = DEFAULT_PARKED_PATH): { version: 1; updatedAt: string; parked: ParkedCandidate[] } {
  if (fs.existsSync(parkedPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(parkedPath, "utf-8"));
      if (parsed && Array.isArray(parsed.parked)) return parsed;
    } catch {}
  }
  return { version: 1, updatedAt: new Date().toISOString(), parked: [] };
}

export function saveParkedRegistry(
  doc: { version: 1; updatedAt: string; parked: ParkedCandidate[] },
  parkedPath = DEFAULT_PARKED_PATH,
): void {
  fs.mkdirSync(path.dirname(parkedPath), { recursive: true });
  doc.updatedAt = new Date().toISOString();
  const tmp = `${parkedPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + "\n");
  fs.renameSync(tmp, parkedPath);
}

/**
 * Evaluate parked candidates against current champion & resolved blockers.
 * Returns items whose unpark condition is now met -> ready for automatic REBASE + REBUILD (not rewrite).
 */
export function evaluateParkedForUnpark(
  parked: ParkedCandidate[],
  caps: SystemCapabilities,
): { readyToUnpark: ParkedCandidate[]; stillParked: ParkedCandidate[] } {
  const resolved = new Set(caps.resolvedBlockers.map((s) => s.toLowerCase()));
  const readyToUnpark: ParkedCandidate[] = [];
  const stillParked: ParkedCandidate[] = [];

  for (const item of parked) {
    if (item.unparkedAt) continue;
    const cond = item.unparkCondition;
    let unpark = false;
    if (cond.type === "blocker_fixed" && cond.blockerId) {
      unpark = resolved.has(cond.blockerId.toLowerCase());
    } else if (cond.type === "context_cap_widened" && typeof cond.minPositions === "number") {
      unpark = caps.maxContextPositions >= cond.minPositions;
    } else if (cond.type === "base_changed" && cond.prevBaseCommit) {
      unpark = caps.championCommit !== cond.prevBaseCommit;
    }
    if (unpark) readyToUnpark.push(item);
    else stillParked.push(item);
  }
  return { readyToUnpark, stillParked };
}

/**
 * Plan automatic CPU rebase-and-rebuild jobs whenever a new champion lands (instead of dropping old-base items).
 * Clean rebases run automatically on CPU; only git rebase conflicts (or entries lacking a branch/commit) route to the owner.
 */
export function planRebaseRebuildOnChampion(opts: {
  newChampionCommit: string;
  queuedCandidates: Array<{
    label: string;
    baseCommit?: string;
    worktreeBranch?: string;
    commit?: string;
    env?: Record<string, string>;
    owner?: string;
  }>;
  unparkedCandidates?: ParkedCandidate[];
}): RebaseRebuildJob[] {
  const jobs: RebaseRebuildJob[] = [];
  const seen = new Set<string>();

  for (const c of opts.queuedCandidates) {
    if (!c.label || seen.has(c.label)) continue;
    if (c.baseCommit && c.baseCommit === opts.newChampionCommit) continue;
    seen.add(c.label);
    const hasGitSource = Boolean(c.worktreeBranch || c.commit || (c.env && Object.keys(c.env).length > 0));
    jobs.push({
      label: c.label,
      oldBaseCommit: c.baseCommit || "unknown",
      newBaseCommit: opts.newChampionCommit,
      worktreeBranch: c.worktreeBranch,
      commit: c.commit,
      env: c.env,
      owner: c.owner,
      source: "stale_queue",
      action: hasGitSource ? "cpu_rebase_rebuild" : "route_to_owner_no_branch",
    });
  }

  for (const p of opts.unparkedCandidates || []) {
    if (!p.label || seen.has(p.label)) continue;
    seen.add(p.label);
    const hasGitSource = Boolean(p.worktreeBranch || p.commit || (p.env && Object.keys(p.env).length > 0));
    jobs.push({
      label: p.label,
      oldBaseCommit: p.baseCommit || "unknown",
      newBaseCommit: opts.newChampionCommit,
      worktreeBranch: p.worktreeBranch,
      commit: p.commit,
      env: p.env,
      owner: p.owner,
      source: "unparked",
      unparkReason: p.unparkCondition.description,
      action: hasGitSource ? "cpu_rebase_rebuild" : "route_to_owner_no_branch",
    });
  }

  return jobs;
}

/**
 * Duplicate-only branch deletion policy (Rule 1):
 * A branch/ref may ONLY be deleted if another retained branch/archive record already preserves
 * the exact same `(commit, programsSha256)` — never delete unique built work!
 */
export function selectDuplicateOnlyBranchesToDelete(
  branches: Array<{ branch: string; commit?: string; programsSha256?: string; protected?: boolean }>,
  archivedCommits: Set<string>,
): { keep: string[]; deletePureDuplicates: string[] } {
  const seenKey = new Set<string>();
  const keep: string[] = [];
  const deletePureDuplicates: string[] = [];

  for (const b of branches) {
    if (b.protected) {
      keep.push(b.branch);
      if (b.commit) seenKey.add(`${b.commit}:${b.programsSha256 || ""}`);
      continue;
    }
    const key = b.commit ? `${b.commit}:${b.programsSha256 || ""}` : "";
    const isPureDuplicate = Boolean(key && (seenKey.has(key) || archivedCommits.has(key)));
    if (isPureDuplicate && seenKey.has(key)) {
      deletePureDuplicates.push(b.branch);
    } else {
      keep.push(b.branch);
      if (key) seenKey.add(key);
    }
  }
  return { keep, deletePureDuplicates };
}
