/**
 * A lane waiting on another lane names what it waits for (loom_block on lane with `artifact`): a job, a commit, or a
 * result file. The supervisor looks for it every 30 s and wakes the waiter when it lands, with where it landed; mail
 * from the awaited lane still wakes it too (extensions/mail.ts). Lanes blocked on another lane were 42.6 lane-hours
 * (q6-hc 17 h on qwen4-q6), and inter-lane coordination was the largest intervention class (764 deliveries).
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, loadConfig } from "./config.ts";
import { JobStore } from "./jobs.ts";
import { inboxRoles } from "./mail.ts";
import { configuredSiblings } from "./siblings.ts";

export interface Artifact {
  kind: "job" | "commit" | "file";
  ref: string;
}

/** `job:NAME`, `commit:SHA`, `file:PATH-OR-GLOB`; without a prefix, a hex string is a commit, a path or glob a file, else a job. */
export function parseArtifact(s: string): Artifact {
  const m = /^(job|commit|file):\s*(.+)$/.exec(s.trim());
  if (m) return { kind: m[1] as Artifact["kind"], ref: m[2].trim() };
  const t = s.trim();
  if (/^[0-9a-f]{7,40}$/i.test(t)) return { kind: "commit", ref: t };
  if (/[/*?[]/.test(t) || /\.\w+$/.test(t)) return { kind: "file", ref: t };
  return { kind: "job", ref: t };
}

/** The canonical form, as stored in the block: kind:ref. */
export const formatArtifact = (a: Artifact) => `${a.kind}:${a.ref}`;

/** A place to look: a workspace and its state directory. */
export interface Place {
  workspace: string;
  stateDir: string;
}

const place = (dir: string): Place | undefined => {
  try {
    const c = loadConfig(dir);
    return { workspace: c.workspace, stateDir: c.stateDir };
  } catch {
    return undefined;
  }
};

/**
 * The awaited lane's workspace, when it can be found: a track of this main, a configured sibling, a role with a
 * workspace inbox, or a sibling directory of that name with a loom-distro.json (a project's lanes sit side by side).
 */
export function laneWorkspace(cfg: LoomConfig, lane: string | undefined, roles: Record<string, { workspace: string }> = inboxRoles()): string | undefined {
  if (!lane) return undefined;
  if (cfg.tracks?.[lane]) return path.resolve(cfg.workspace, cfg.tracks[lane]);
  const sib = configuredSiblings(cfg).find((d) => path.basename(d) === lane);
  if (sib) return sib;
  if (roles[lane]?.workspace) return roles[lane].workspace;
  const beside = path.join(path.dirname(cfg.workspace), lane);
  return path.resolve(beside) !== path.resolve(cfg.workspace) && fs.existsSync(path.join(beside, "loom-distro.json")) ? beside : undefined;
}

/** Where to look for an artifact: the awaited lane first, then this workspace and its tracks. */
export function places(cfg: LoomConfig, lane: string | undefined, roles?: Record<string, { workspace: string }>): Place[] {
  const dirs = [laneWorkspace(cfg, lane, roles), cfg.workspace, ...Object.values(cfg.tracks ?? {}).map((d) => path.resolve(cfg.workspace, d))].filter((d): d is string => !!d);
  const seen = new Set<string>();
  return dirs.flatMap((d) => {
    const p = d === cfg.workspace ? { workspace: cfg.workspace, stateDir: cfg.stateDir } : place(d);
    if (!p || seen.has(p.workspace)) return [];
    seen.add(p.workspace);
    return [p];
  });
}

/** Whether a git repository has a commit (injectable for tests). */
export type GitHas = (dir: string, sha: string) => boolean;
export const gitHas: GitHas = (dir, sha) => spawnSync("git", ["-C", dir, "cat-file", "-e", `${sha}^{commit}`], { timeout: 10_000, stdio: "ignore" }).status === 0;

const mtime = (f: string) => {
  try {
    return fs.statSync(f).mtimeMs;
  } catch {
    return undefined;
  }
};

/**
 * Where the artifact landed, or undefined: a job of that name that ended after the block began, a commit any of the
 * places has, a file (or a glob's match) written after the block began.
 */
export function landed(a: Artifact, sinceMs: number, at: Place[], o: { gitHas?: GitHas } = {}): string | undefined {
  for (const p of at) {
    if (a.kind === "job") {
      const s = new JobStore(path.join(p.stateDir, "jobs")).status(a.ref);
      const end = mtime(path.join(p.stateDir, "jobs", `${a.ref}.exit`));
      if (s && s.state !== "running" && s.state !== "lost" && end !== undefined && end >= sinceMs) return `job ${a.ref} in ${p.workspace} ended: ${s.state}${s.exitCode ? ` (exit ${s.exitCode})` : ""}`;
    } else if (a.kind === "commit") {
      if ((o.gitHas ?? gitHas)(p.workspace, a.ref)) return `commit ${a.ref} is in ${p.workspace}`;
    } else {
      const files = /[*?[]/.test(a.ref) ? fs.globSync(a.ref, { cwd: p.workspace }).map((f) => path.resolve(p.workspace, f)) : [path.resolve(p.workspace, a.ref)];
      const hit = files.find((f) => (mtime(f) ?? -1) >= sinceMs);
      if (hit) return `${hit} was written`;
    }
    // An absolute path is the same file wherever it is looked for.
    if (a.kind === "file" && path.isAbsolute(a.ref)) break;
  }
  return undefined;
}
