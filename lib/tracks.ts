/**
 * Tracks: one main agent drives several lane workspaces (docs/cost-analysis-2026-12.md, "a few busy mains").
 *
 * A main's loom-distro.json names its tracks, `"tracks": {"gfx1201": "../../qwen38dual-lanes/dual-gfx1201", ...}`.
 * Each track keeps its own clone, branch, ledger and job store, as when it was a lane with its own agent; the main's
 * job_start, job_status, job_stop, loom_note and loom_implement take `track` to act there. Implementers on different
 * tracks never touch the same files, so one can run per track at once while the main keeps working (a busy main keeps
 * its prompt cache warm). The qwen38dual lanes ran 7-8 Neon sessions at once in the week of 2026-11-29.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, loadConfig } from "./config.ts";
import { JobStore, formatJob } from "./jobs.ts";
import { Ledger } from "./ledger.ts";

export interface Track {
  name: string;
  dir: string;
  cfg: LoomConfig;
}

/** The main's tracks, in config order. */
export function tracks(cfg: Pick<LoomConfig, "tracks">): Track[] {
  return Object.entries(cfg.tracks ?? {}).map(([name, dir]) => ({ name, dir, cfg: loadConfig(dir) }));
}

/** The named track; no name is the main's own workspace (undefined). An unknown name is an error that lists the tracks. */
export function track(cfg: Pick<LoomConfig, "tracks">, name: string | undefined): Track | undefined {
  if (name === undefined || name === "") return undefined;
  const dir = cfg.tracks?.[name];
  if (!dir) {
    const names = Object.keys(cfg.tracks ?? {});
    throw new Error(names.length ? `no track named ${name}; tracks: ${names.join(", ")}` : `no track named ${name}: this workspace has no tracks (tracks in loom-distro.json)`);
  }
  return { name, dir, cfg: loadConfig(dir) };
}

/** The track whose directory holds this path (absolute, or relative to `cwd`), if any. */
export function trackOf(cfg: Pick<LoomConfig, "tracks">, cwd: string, p: string): Track | undefined {
  const abs = path.resolve(cwd, p);
  for (const [name, dir] of Object.entries(cfg.tracks ?? {})) {
    const rel = path.relative(dir, abs);
    if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) return { name, dir, cfg: loadConfig(dir) };
  }
  return undefined;
}

/** A job store's worker jobs: the agent's own, not the harness's runners, scouts or releases. */
export const workerJobs = (store: JobStore) =>
  store.list().filter((j) => j.state === "running" && !j.name.startsWith("loom-trials") && !j.name.startsWith("supervise-") && !j.name.startsWith("autorelease-") && !j.name.startsWith("loom-champion-check") && !j.name.startsWith("boxfill-"));

/** Every track's running worker jobs, as "track/job" names. */
export function trackJobsRunning(cfg: Pick<LoomConfig, "tracks">): string[] {
  return tracks(cfg).flatMap((t) => workerJobs(new JobStore(path.join(t.cfg.stateDir, "jobs"))).map((j) => `${t.name}/${j.name}`));
}

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * One track's lines for the main's compaction summary: its branch, running jobs, its last handoff (or newest
 * decisions and findings when it has none newer), so the main resumes every track after a compaction.
 */
export function trackSummary(t: Track): string[] {
  let branch = "";
  try {
    const head = fs.readFileSync(path.join(t.dir, ".git", "HEAD"), "utf-8").trim();
    branch = head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 10);
  } catch {
    // not a git clone
  }
  const jobs = workerJobs(new JobStore(path.join(t.cfg.stateDir, "jobs"))).map(formatJob);
  const ledger = new Ledger(t.cfg.ledgerPath);
  const handoff = ledger.notes(["handoff"])[0];
  const notes = ledger.notes(["decision", "finding", "gotcha"]).filter((n) => !handoff || n.ts >= handoff.ts).slice(0, 3);
  return [
    `### ${t.name} (${t.dir}${branch ? `, branch ${branch}` : ""})`,
    ...(jobs.length ? [`running: ${jobs.join("; ")}`] : []),
    ...(handoff ? [`handoff ${handoff.ts.slice(0, 16).replace("T", " ")}: ${trim(handoff.text ?? "", 900)}`] : []),
    ...notes.map((n) => `- [${n.noteKind}] ${trim(n.text ?? "", 300)}`),
  ];
}
