/**
 * GPU hardware-fault latch, D-state hang detector, and per-stage timeout helpers.
 *
 * Credits:
 * - Hardware-fault latch (`$KLT_STOP`) and Linux `/proc/<pid>/stat` D-state + `/dev/kfd`/`/dev/dri/renderD*`
 *   GPU-FD hang detection adapted from Nathan Wilson (`Nathanw1014/kernel-loop-tools`, MIT):
 *   https://github.com/Nathanw1014/kernel-loop-tools
 * - Per-stage GPU timeout budgets informed by KernelBrain (Shuai Che & Gang Peng, Microsoft, 2026):
 *   https://arxiv.org/abs/2608.02611
 *
 * Self-contained, directly importable by both loom-distro and loom-lite.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";

export type TrialStageName = "build" | "compile" | "serveCheck" | "perf" | "confirm" | "guards" | "gate" | "profile";

export interface GpuFaultLatch {
  box: string;
  at: string;
  reason: string;
  trial?: string;
  stage?: string;
  dStatePids?: number[];
}

export interface DStateGpuProc {
  pid: number;
  comm: string;
  state: string;
  gpuFds: string[];
}

export function faultLatchPath(stateDir: string, box = "local"): string {
  const safe = box.replace(/[^a-zA-Z0-9._-]/g, "_");
  return path.join(stateDir, `gpu-fault.${safe}.json`);
}

export function readFaultLatch(stateDir: string, box = "local"): GpuFaultLatch | undefined {
  const p = faultLatchPath(stateDir, box);
  if (!fs.existsSync(p)) return undefined;
  try {
    return JSON.parse(fs.readFileSync(p, "utf-8")) as GpuFaultLatch;
  } catch {
    return { box, at: new Date().toISOString(), reason: `unreadable fault latch at ${p}` };
  }
}

export function writeFaultLatch(stateDir: string, latch: Omit<GpuFaultLatch, "at"> & { at?: string }): GpuFaultLatch {
  const rec: GpuFaultLatch = { ...latch, at: latch.at ?? new Date().toISOString() };
  fs.mkdirSync(stateDir, { recursive: true });
  const p = faultLatchPath(stateDir, rec.box);
  const tmp = `${p}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(rec, null, 2)}\n`);
  fs.renameSync(tmp, p);
  return rec;
}

export function clearFaultLatch(stateDir: string, box = "local"): boolean {
  const p = faultLatchPath(stateDir, box);
  if (!fs.existsSync(p)) return false;
  fs.rmSync(p, { force: true });
  return true;
}

/** Parse process comm & single-char state from Linux `/proc/<pid>/stat`. Handles spaces/parens in comm safely. */
export function parseProcStat(statText: string): { comm: string; state: string } | undefined {
  const open = statText.indexOf("(");
  const close = statText.lastIndexOf(")");
  if (open < 0 || close <= open) return undefined;
  const comm = statText.slice(open + 1, close);
  const rest = statText.slice(close + 1).trim();
  const state = rest.split(/\s+/)[0];
  return state ? { comm, state } : undefined;
}

const GPU_FD_RE = /^\/dev\/(kfd|dri\/renderD\d+)$/;

/**
 * Scan Linux `/proc` (or a mock root in tests) for processes stuck in uninterruptible sleep (`D` state)
 * that hold an open `/dev/kfd` or `/dev/dri/renderD*` file descriptor.
 */
export function findDStateGpuProcs(procRoot = "/proc"): DStateGpuProc[] {
  if (!fs.existsSync(procRoot)) return [];
  const out: DStateGpuProc[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return [];
  }
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let stat: string;
    try {
      stat = fs.readFileSync(path.join(procRoot, name, "stat"), "utf-8");
    } catch {
      continue;
    }
    const parsed = parseProcStat(stat);
    if (!parsed || parsed.state !== "D") continue;
    const fdDir = path.join(procRoot, name, "fd");
    let fds: string[];
    try {
      fds = fs.readdirSync(fdDir);
    } catch {
      continue;
    }
    const gpuFds: string[] = [];
    for (const fd of fds) {
      try {
        const target = fs.readlinkSync(path.join(fdDir, fd));
        if (GPU_FD_RE.test(target)) gpuFds.push(target);
      } catch {
        // fd closed or inaccessible
      }
    }
    if (gpuFds.length) out.push({ pid, comm: parsed.comm, state: parsed.state, gpuFds: [...new Set(gpuFds)] });
  }
  return out;
}

/**
 * Resolve timeout (ms) for a trial stage from `cfg.trial.stageTimeoutsMs[stage]`, falling back to `fallbackMs`
 * (default 3_600_000 ms for full backward compatibility when unconfigured).
 */
export function stageTimeoutMs(cfg: Pick<LoomConfig, "trial">, stage: TrialStageName, fallbackMs = 3_600_000): number {
  const v = cfg.trial?.stageTimeoutsMs?.[stage];
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallbackMs;
}
