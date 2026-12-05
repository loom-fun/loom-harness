/**
 * Per-job Linux memory cap via `systemd-run --user --scope` + `oom_score_adj = 1000`.
 *
 * A runaway local job (e.g. a loom-check hitting 101 GB RSS on 2026-11-29) must hit its own
 * scope's MemoryMax and die alone (exit 137) instead of triggering global OOM and taking down
 * the tmux / agent scopes. Falls back cleanly to plain spawn when systemd-run is absent
 * (Windows, macOS, or Linux without a user systemd instance).
 */

import { spawnSync } from "node:child_process";
import * as path from "node:path";

export const DEFAULT_MEMORY_MAX = "24G";
export const DEFAULT_OOM_SCORE_ADJ = 1000;

/** Normalize a memory cap (24, "24", "24G", "512M") to a systemd MemoryMax string, or undefined if disabled. */
export function formatMemoryMax(v?: number | string | false | null): string | undefined {
  if (v === undefined) return DEFAULT_MEMORY_MAX;
  if (v === false || v === null || v === 0) return undefined;
  if (typeof v === "number") return Number.isFinite(v) && v > 0 ? `${v}G` : undefined;
  const s = String(v).trim();
  if (!s || s === "0" || s.toLowerCase() === "off" || s.toLowerCase() === "none") return undefined;
  return /^\d+(\.\d+)?$/.test(s) ? `${s}G` : s;
}

let cachedSystemdRun: boolean | undefined;

/** Test helper to reset the cached systemd-run probe. */
export function _resetMemcapCache(): void {
  cachedSystemdRun = undefined;
}

/** True when `systemd-run --user --scope` works on this host (cached once per process). */
export function hasSystemdRun(opts: { platform?: string; probe?: () => boolean } = {}): boolean {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux") return false;
  if (opts.probe) return opts.probe();
  if (cachedSystemdRun !== undefined) return cachedSystemdRun;
  try {
    const r = spawnSync("systemd-run", ["--user", "--scope", "-q", "--", "true"], {
      stdio: "ignore",
      timeout: 3000,
    });
    cachedSystemdRun = !r.error && r.status === 0;
  } catch {
    cachedSystemdRun = false;
  }
  return cachedSystemdRun;
}

export interface WrapCapOpts {
  /** Memory limit (default "24G"; false/0 disables). */
  memoryMax?: number | string | false | null;
  /** Value written to /proc/self/oom_score_adj inside the child (default 1000). */
  oomScoreAdj?: number;
  /** Override systemd-run detection (tests). */
  useSystemdRun?: boolean;
  /** Override process.platform (tests). */
  platform?: string;
}

export interface WrappedCommand {
  cmd: string;
  args: string[];
  capped: boolean;
  memoryMax?: string;
}

const oomAdjPrefix = (adj: number) => `echo ${adj} > /proc/self/oom_score_adj 2>/dev/null || true`;

/**
 * Wrap a command in `systemd-run --user --scope -q -p MemoryMax=<cap> -p MemorySwapMax=0` and
 * set `/proc/self/oom_score_adj` to `oomScoreAdj` (default 1000) before execing the workload.
 * Falls back to plain spawn when systemd-run is unavailable (Windows, macOS, etc.).
 */
export function wrapMemoryCap(cmd: string, args: string[], opts: WrapCapOpts = {}): WrappedCommand {
  const memoryMax = formatMemoryMax(opts.memoryMax);
  if (!memoryMax) return { cmd, args, capped: false };
  const platform = opts.platform ?? process.platform;
  const adj = opts.oomScoreAdj ?? DEFAULT_OOM_SCORE_ADJ;
  const canScope = opts.useSystemdRun !== undefined ? opts.useSystemdRun && platform === "linux" : hasSystemdRun({ platform });
  const isBashC = (cmd === "bash" || cmd === "/bin/bash" || cmd === "/usr/bin/bash") && args.length === 2 && args[0] === "-c";
  const isShC = (cmd === "sh" || cmd === "/bin/sh") && args.length === 2 && args[0] === "-c";

  if (!canScope) {
    // Plain-spawn fallback off Linux or without systemd-run; on Linux still bump oom_score_adj for bash -c / sh -c.
    if (platform === "linux" && (isBashC || isShC)) {
      return { cmd, args: ["-c", `${oomAdjPrefix(adj)}\n${args[1]}`], capped: false };
    }
    return { cmd, args, capped: false };
  }

  const scopeArgs = ["--user", "--scope", "-q", "-p", `MemoryMax=${memoryMax}`, "-p", "MemorySwapMax=0", "--"];
  if (isBashC || isShC) {
    return {
      cmd: "systemd-run",
      args: [...scopeArgs, cmd, "-c", `${oomAdjPrefix(adj)}\n${args[1]}`],
      capped: true,
      memoryMax,
    };
  }
  return {
    cmd: "systemd-run",
    args: [...scopeArgs, "bash", "-c", `${oomAdjPrefix(adj)}; exec "$@"`, "_", cmd, ...args],
    capped: true,
    memoryMax,
  };
}

/**
 * Shell-quoted inner command for JobStore.start(): keeps the tiny outer exit-code writer outside
 * the scope so even if cgroup OOM kills every process in the scope, the exit file still records 137.
 */
export function scopedShellLine(innerCmd: string, opts: WrapCapOpts = {}): { line: string; capped: boolean; memoryMax?: string } {
  const sq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const memoryMax = formatMemoryMax(opts.memoryMax);
  const platform = opts.platform ?? process.platform;
  const adj = opts.oomScoreAdj ?? DEFAULT_OOM_SCORE_ADJ;
  const body = `${oomAdjPrefix(adj)}\n(\n${innerCmd}\n)`;
  if (!memoryMax) return { line: `(\n${innerCmd}\n)`, capped: false };
  const canScope = opts.useSystemdRun !== undefined ? opts.useSystemdRun && platform === "linux" : hasSystemdRun({ platform });
  if (!canScope) {
    return { line: platform === "linux" ? `(\n${body}\n)` : `(\n${innerCmd}\n)`, capped: false };
  }
  return {
    line: `systemd-run --user --scope -q -p MemoryMax=${sq(memoryMax)} -p MemorySwapMax=0 -- bash -c ${sq(body)}`,
    capped: true,
    memoryMax,
  };
}

const AUTO_CAP_BINS = new Set(["bash", "sh", "python", "python3", "loom-check", "loom-compile", "loom-test", "loom-run", "loom-serve", "llama-server", "llama-cli", "llama-bench"]);

/** Whether defaultRunner() should automatically apply the default memory cap when opts.memoryMax is omitted. */
export function shouldAutoCapExec(cmd: string, opts: { memoryMax?: number | string | false | null; reapOnExit?: boolean } = {}): boolean {
  if (opts.memoryMax !== undefined) return formatMemoryMax(opts.memoryMax) !== undefined;
  if (opts.reapOnExit) return true;
  const bin = path.basename(cmd);
  return AUTO_CAP_BINS.has(bin) || bin.startsWith("python3.") || bin.startsWith("loom-");
}
