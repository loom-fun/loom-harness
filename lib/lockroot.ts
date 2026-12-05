// Where the locks shared between workspaces live (model-agnostic, multi-workspace; 2026-11-26): GPU locks (local and
// boxes), box holds, the CPU lock and the measuring markers. Config `locks.root` (default: the workspace's own state
// directory, as before). Two workspaces on one machine point it at the same directory; tonight qwen35 points it at
// inkling2's state directory, so Inkling's running processes (on older code) and qwen35's share every lock without a
// migration. resolveConfig registers each workspace's root; lock code asks by state directory.
import * as fs from "node:fs";
import * as path from "node:path";

const roots = new Map<string, string>();

export function registerLockRoot(stateDir: string, root: string | undefined): void {
  roots.set(path.resolve(stateDir), path.resolve(root ?? stateDir));
}

/** The lock root of a workspace's state directory (its own, unless locks.root says otherwise). */
export function lockRootFor(stateDir: string): string {
  return roots.get(path.resolve(stateDir)) ?? stateDir;
}

/** A workspace's tag in run markers and lock records: its directory name. */
export const workspaceTag = (workspace: string): string => path.basename(path.resolve(workspace)).replace(/[^\w.-]/g, "_");

/** Who owns run markers here: a workspace's own prefix, and unprefixed (older) markers if it owns the lock root. */
export interface MarkerOwner {
  tag: string;
  legacy: boolean;
}
export const markerOwner = (cfg: { workspace: string; stateDir: string }): MarkerOwner => ({
  tag: workspaceTag(cfg.workspace),
  legacy: path.resolve(lockRootFor(cfg.stateDir)) === path.resolve(cfg.stateDir),
});

/** Whether a run-marker value belongs to this workspace. */
export function markerIsOurs(value: string, owner: MarkerOwner | undefined): boolean {
  if (!owner) return true;
  return value.startsWith(`${owner.tag}:`) || (owner.legacy && !value.includes(":"));
}

/** This workspace measuring (or not), visible to the other workspaces' quiet checks: <root>/measuring/<tag>.json. */
export function writeMeasuringMarker(stateDir: string, tag: string, m: { trial: string; stage: string; since: string } | undefined): void {
  const file = path.join(lockRootFor(stateDir), "measuring", `${tag}.json`);
  if (!m) {
    fs.rmSync(file, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ ...m, at: new Date().toISOString() }));
}

/** Other workspaces measuring on this machine: their markers under the lock root, and the root owner's own state. */
export function othersMeasuring(stateDir: string, ownTag: string, maxAgeMs = 6 * 3600_000, now = Date.now()): { trial: string; stage: string; since: string; ws: string } | undefined {
  const root = lockRootFor(stateDir);
  const dir = path.join(root, "measuring");
  try {
    for (const f of fs.readdirSync(dir)) {
      const ws = f.replace(/\.json$/, "");
      if (ws === ownTag) continue;
      const m = JSON.parse(fs.readFileSync(path.join(dir, f), "utf-8"));
      if (now - Date.parse(m.since) < maxAgeMs) return { ...m, ws };
    }
  } catch {
    // none
  }
  // The root's own workspace on older code records measuring only in its state.json.
  if (path.resolve(root) !== path.resolve(stateDir)) {
    try {
      const st = JSON.parse(fs.readFileSync(path.join(root, "state.json"), "utf-8"));
      if (st.measuring?.since && now - Date.parse(st.measuring.since) < maxAgeMs) return { ...st.measuring, ws: path.basename(path.dirname(root)) };
    } catch {
      // no state
    }
  }
  return undefined;
}
