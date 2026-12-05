/**
 * Which GPU processes are ours.
 *
 * A process counts as ours if this harness started it (its pid was recorded when
 * it appeared during a bash call or a trial) or if it descends from a job we
 * started. Everything else on the GPU belongs to someone else, and is never
 * stopped. Recorded pids that no longer exist are forgotten, so a recycled pid
 * is not mistaken for ours.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { Proc } from "./gpu.ts";

const file = (stateDir: string) => path.join(stateDir, "owned.json");

export function readOwned(stateDir: string): Array<{ pid: number; comm: string; startedAt: string }> {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), "utf-8"));
  } catch {
    return [];
  }
}

export function addOwned(stateDir: string, procs: Proc[], now = new Date()): void {
  if (!procs.length) return;
  const cur = readOwned(stateDir);
  const have = new Set(cur.map((o) => o.pid));
  for (const p of procs) if (!have.has(p.pid)) cur.push({ pid: p.pid, comm: p.comm, startedAt: now.toISOString() });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file(stateDir), JSON.stringify(cur));
}

/** Drop recorded pids that are gone, or whose name no longer matches (a recycled pid). */
export function pruneOwned(stateDir: string, live: Proc[]): void {
  const byPid = new Map(live.map((p) => [p.pid, p]));
  const kept = readOwned(stateDir).filter((o) => byPid.get(o.pid)?.comm === o.comm);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file(stateDir), JSON.stringify(kept));
}

export { foreignGpu } from "./gpu.ts";
