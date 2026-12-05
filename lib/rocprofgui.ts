/**
 * Read-only headless adapter for `pwilkin/ROCprofGUI` ("rocprof studio", MIT):
 * https://github.com/pwilkin/ROCprofGUI
 *
 * Drives `rocprof-studio --headless` (loopback MCP on 127.0.0.1) or `profile-core` CLI against native HRX/Loom
 * `.irpf` v2.0 bundles and `.compile-report.json` files without touching the GPU during live trials.
 * Self-contained, directly importable by both loom-distro and loom-lite.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface RocprofStudioInstall {
  available: boolean;
  binary?: string;
  mode?: "headless-mcp" | "profile-core-cli";
  reason?: string;
}

export interface WaitDependencySummary {
  kernel: string;
  totalWaits: number;
  vmcntWaits: number;
  lgkmcntWaits: number;
  hiddenRatio?: number;
  topBottlenecks: string[];
}

/**
 * Locate an installed `rocprof-studio` or `profile-core` binary via `ROCPROF_STUDIO_BIN` or standard search paths.
 * Never spawns cargo or touches network; pure filesystem check.
 */
export function discoverRocprofStudio(opts: { env?: NodeJS.ProcessEnv; extraDirs?: string[] } = {}): RocprofStudioInstall {
  const env = opts.env ?? process.env;
  const explicit = env.ROCPROF_STUDIO_BIN;
  if (explicit && fs.existsSync(explicit)) {
    const mode = path.basename(explicit).includes("profile-core") ? "profile-core-cli" : "headless-mcp";
    return { available: true, binary: explicit, mode };
  }
  const home = env.HOME ?? "";
  const dirs = [
    ...(opts.extraDirs ?? []),
    ...(env.PATH ? env.PATH.split(path.delimiter) : []),
    path.join(home, ".cache", "rocprofgui", "target", "release"),
    path.join(home, ".local", "bin"),
    path.join(home, "Projects", "ROCprofGUI", "target", "release"),
  ].filter(Boolean);
  for (const d of dirs) {
    for (const [name, mode] of [
      ["rocprof-studio", "headless-mcp"],
      ["profile-core", "profile-core-cli"],
    ] as const) {
      const cand = path.join(d, name);
      if (fs.existsSync(cand)) return { available: true, binary: cand, mode };
    }
  }
  return {
    available: false,
    reason: "rocprof-studio / profile-core not found (set ROCPROF_STUDIO_BIN or build pwilkin/ROCprofGUI)",
  };
}

/**
 * Build verified loopback-only headless MCP arguments for `rocprof-studio --headless` (verified on v0.4.0 @ b9e5b8cf).
 * `rocprof-studio` always binds `127.0.0.1` and authenticates with the bearer token at `~/.rocprofgui/mcp/token`.
 */
export function buildHeadlessMcpArgs(opts: { port?: number } = {}): string[] {
  const port = opts.port ?? 8765;
  return ["--headless", "--mcp-port", String(port)];
}

/** Default path where `rocprof-studio --headless` writes its loopback MCP bearer token. */
export function rocprofTokenPath(home = process.env.HOME ?? ""): string {
  return path.join(home, ".rocprofgui", "mcp", "token");
}

/** Parse wait-dependency JSON output from ROCprofGUI `waits.rs` / `hidden.rs` MCP or `profile-core` CLI. */
export function parseWaitDependencyReport(raw: unknown): WaitDependencySummary | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const r = raw as Record<string, unknown>;
  const kernel = typeof r.kernel === "string" ? r.kernel : typeof r.name === "string" ? r.name : "";
  if (!kernel) return undefined;
  const vmcnt = Number(r.vmcnt_waits ?? r.vmcntWaits ?? 0) || 0;
  const lgkmcnt = Number(r.lgkmcnt_waits ?? r.lgkmcntWaits ?? 0) || 0;
  const total = Number(r.total_waits ?? r.totalWaits ?? vmcnt + lgkmcnt) || vmcnt + lgkmcnt;
  const hidden = r.hidden_ratio ?? r.hiddenRatio;
  const bottlenecks = Array.isArray(r.top_bottlenecks ?? r.topBottlenecks)
    ? ((r.top_bottlenecks ?? r.topBottlenecks) as unknown[]).map(String)
    : [];
  return {
    kernel,
    totalWaits: total,
    vmcntWaits: vmcnt,
    lgkmcntWaits: lgkmcnt,
    ...(typeof hidden === "number" && Number.isFinite(hidden) ? { hiddenRatio: hidden } : {}),
    topBottlenecks: bottlenecks,
  };
}
