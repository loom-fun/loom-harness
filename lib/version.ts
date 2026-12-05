/**
 * Which harness code each long-lived process runs. A node process loads loom-distro once, when it starts: the agent's
 * extensions at the session's last reload, the trial runner when its job started, the CLI at each invocation. On the
 * Inkling run three versions were live at once (extensions 01:48, runner 04:09, disk later): the runner built lever
 * goals from an opportunity map without the measured ceilings committed after it started. Each process records its
 * version under its role; status shows them side by side, and a runner whose code differs from a session reloaded
 * after it started exits between trials, so the next one starts on the session's code.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { HARNESS_ROOT } from "./config.ts";
import { type HarnessState, updateState } from "./state.ts";

const CODE = ["lib", "extensions", "scripts", "prompts", "templates"];

/** The harness code on disk now: commit, plus a hash of uncommitted changes to its code ("3d11cf2+a1b2c3"). */
export function diskVersion(root = HARNESS_ROOT): string {
  try {
    const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    const head = git("rev-parse", "--short", "HEAD").trim();
    const diff = git("diff", "HEAD", "--", ...CODE);
    return diff ? `${head}+${createHash("sha256").update(diff).digest("hex").slice(0, 6)}` : head;
  } catch {
    return "unknown";
  }
}

/**
 * Harness code files that differ from the last commit: modified, staged, deleted or untracked under the code
 * directories (an untracked extensions/*.ts is loaded by pi like any other). Empty for a clean tree; undefined when git
 * cannot tell.
 */
export function dirtyCode(root = HARNESS_ROOT): string[] | undefined {
  try {
    const out = execFileSync("git", ["-C", root, "status", "--porcelain", "--untracked-files=all", "--", ...CODE], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split("\n").filter(Boolean).map((l) => l.slice(3));
  } catch {
    return undefined;
  }
}

/**
 * Why a long-lived process (a trial runner, a session reload) must not load the harness code now, if it must not:
 * the checkout has uncommitted code, so it would run work in progress (2026-11-25: a runner restarted between trials
 * onto a developer's edits while a trial measured). Develop in a git worktree; the live checkout holds committed code.
 * LOOM_DISTRO_ALLOW_DIRTY=1 overrides. Tests skip the check unless LOOM_DISTRO_CHECK_DIRTY_ROOT names a tree to check.
 */
export function dirtyRefusal(root = HARNESS_ROOT, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.LOOM_DISTRO_ALLOW_DIRTY === "1") return undefined;
  if (env.LOOM_DISTRO_TEST && !env.LOOM_DISTRO_CHECK_DIRTY_ROOT) return undefined;
  const r = env.LOOM_DISTRO_CHECK_DIRTY_ROOT || root;
  const files = dirtyCode(r);
  if (!files?.length) return undefined;
  return `the harness checkout ${r} has uncommitted code (${files.slice(0, 6).join(", ")}${files.length > 6 ? `, +${files.length - 6} more` : ""}): commit it or restore it (develop in a git worktree), then try again; LOOM_DISTRO_ALLOW_DIRTY=1 overrides`;
}

/** This process's version: the code on disk when it loaded. */
export const LOADED_VERSION = diskVersion();

/** Record that a process in `role` ("session", "runner", "runner-rig2") runs this code. */
export function recordLoaded(stateDir: string, role: string, version = LOADED_VERSION, now = new Date(), pid = process.pid): void {
  updateState(stateDir, (s) => {
    s.loaded = { ...(s.loaded ?? {}), [role]: { version, at: now.toISOString(), pid } };
  });
}

/**
 * Should a runner that loaded at `startedAt` with `version` stop before its next trial? When the session has reloaded
 * since onto different code: the runner's verdict path (lever goals, stack, mechanism) then runs the session's code.
 */
export function runnerStale(st: HarnessState, version: string, startedAt: string): string | undefined {
  const s = st.loaded?.session;
  if (!s || s.version === version || Date.parse(s.at) <= Date.parse(startedAt)) return undefined;
  return `the session reloaded onto ${s.version} at ${s.at.slice(11, 16)} UTC; this runner runs ${version}`;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Status lines: each live role's version and when it loaded, the disk's, and a warning when they differ. */
export function codeLines(st: HarnessState, disk: string, isAlive: (pid: number) => boolean = alive): string[] {
  const loaded = Object.entries(st.loaded ?? {}).filter(([, l]) => isAlive(l.pid));
  if (!loaded.length) return [];
  const parts = loaded.map(([role, l]) => `${role} ${l.version} (loaded ${l.at.slice(11, 16)} UTC)`);
  const versions = new Set([...loaded.map(([, l]) => l.version), disk]);
  return [`  harness code: ${parts.join(", ")}, disk ${disk}${versions.size > 1 ? ` - ${versions.size} VERSIONS LIVE (a reload brings the session to disk; the runner follows between trials)` : ""}`];
}

/** Trials are queued but no runner takes them (one stopped for a reload, or died): start the runners again. */
export function runnersIdleWithWork(queuedCount: number, runnerRunning: boolean, paused: boolean): boolean {
  return queuedCount > 0 && !runnerRunning && !paused;
}
