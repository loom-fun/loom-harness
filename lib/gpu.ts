/**
 * Is the GPU ours to use right now?
 *
 * Benchmark numbers are only worth recording on a quiet machine, and on Strix
 * Halo another process on the GPU (or a qualify/finalize job) also corrupts
 * *its* numbers. So every stage that uses the GPU first passes `preflight`,
 * which refuses, with the reason, when something else is running. The harness
 * never kills such a process; it only ever stops processes it started itself,
 * found by comparing the process list before and after a stage. One exception, behind gpu.reapGateOrphans (off by
 * default): a loom-serve a dead self-consistency gate left behind (gateOrphans) is stopped by pid before preflight
 * would call it "not ours".
 */

import * as fs from "node:fs";
import { emitEvent } from "./events.ts";
import { type MarkerOwner, markerIsOurs, markerOwner } from "./lockroot.ts";
import type { Runner } from "./exec.ts";
import { isWindows, memAvailable, processTable } from "./platform.ts";
import type { LoomConfig } from "./config.ts";

export interface Proc {
  pid: number;
  ppid: number;
  etimes: number;
  comm: string;
  args: string;
}

/** Programs that hold the GPU or its memory for a long time. */
const GPU_COMMS = /^(loom-serve|llama-server|llama-bench|llama-cli|vllm|rocprof\w*|loom-run)$/;

export async function listProcs(run: Runner, platform = process.platform): Promise<Proc[]> {
  const table = await processTable(run, platform);
  const out: Proc[] = [];
  for (const line of table.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
    if (m) out.push({ pid: +m[1], ppid: +m[2], etimes: +m[3], comm: m[4], args: m[5] });
  }
  return out;
}

export const gpuProcs = (procs: Proc[]): Proc[] => procs.filter((p) => GPU_COMMS.test(p.comm));

export interface Probe {
  procs(): Promise<Proc[]>;
  /** GPU busy percent samples, or [] when unreadable. */
  busy(): number[];
  tempC(): number | undefined;
  exists(p: string): boolean;
  memAvailableBytes(): number | undefined;
  /** Refresh values that are expensive to read on this platform (Windows memory); a no-op elsewhere. */
  refresh?(): Promise<void>;
  /** A process's working directory (Linux /proc), for gateOrphans; undefined when unreadable. */
  cwdOf?(pid: number): string | undefined;
  /** Signal one process (by pid, never by name) and whether it is still alive: for gpu.reapGateOrphans. */
  kill?(pid: number, signal: "SIGTERM" | "SIGKILL"): void;
  alive?(pid: number): boolean;
}

/**
 * loom-serve processes a dead self-consistency gate left behind (scripts/gate_self_consistency.py starts each server in
 * its own session with a deployment file in a gate_sc_* temp dir; a preempted gate died without stopping it, 2026-11-28,
 * pid 91877 for 47 min): the deployment file is under a gate_sc_* dir, the server was reparented (to init or a systemd
 * subreaper: the gate that started it is gone), and it runs in this workspace (its cwd). Nothing else qualifies.
 */
export function gateOrphans(procs: Proc[], workspace: string, cwdOf: (pid: number) => string | undefined): Proc[] {
  const comm = new Map(procs.map((p) => [p.pid, p.comm]));
  return gpuProcs(procs).filter(
    (p) => p.comm === "loom-serve" && /--model=\S*\/gate_sc_[A-Za-z0-9_]+\/dep_[^\s/]+\.json(\s|$)/.test(p.args) && (p.ppid === 1 || comm.get(p.ppid) === "systemd") && cwdOf(p.pid) === workspace,
  );
}

export function systemProbe(cfg: LoomConfig, run: Runner): Probe {
  let winMem: number | undefined;
  const readNum = (p: string) => {
    try {
      const v = Number(fs.readFileSync(p, "utf-8").trim());
      return Number.isFinite(v) ? v : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    procs: () => listProcs(run),
    busy: () => {
      const v = readNum(cfg.gpu.sysfsBusy);
      return v === undefined ? [] : [v];
    },
    tempC: () => {
      try {
        for (const d of fs.readdirSync("/sys/class/drm/card1/device/hwmon")) {
          const t = readNum(`/sys/class/drm/card1/device/hwmon/${d}/temp1_input`);
          if (t !== undefined) return t / 1000;
        }
      } catch {
        // no hwmon
      }
      return undefined;
    },
    exists: (p) => fs.existsSync(p),
    cwdOf: (pid) => {
      try {
        return fs.readlinkSync(`/proc/${pid}/cwd`);
      } catch {
        return undefined;
      }
    },
    kill: (pid, signal) => {
      try {
        process.kill(pid, signal);
      } catch {
        // already gone
      }
    },
    alive: (pid) => {
      try {
        return !/^\d+ \(.*\) Z/.test(fs.readFileSync(`/proc/${pid}/stat`, "utf-8"));
      } catch {
        return false;
      }
    },
    memAvailableBytes: () => {
      if (isWindows()) return winMem;
      try {
        const m = /MemAvailable:\s+(\d+) kB/.exec(fs.readFileSync("/proc/meminfo", "utf-8"));
        return m ? Number(m[1]) * 1024 : undefined;
      } catch {
        return undefined;
      }
    },
    refresh: async () => {
      if (isWindows()) winMem = await memAvailable(run).catch(() => undefined);
    },
  };
}

/**
 * GPU processes in `procs` that are neither recorded as ours, nor descended from one of `roots` (job pids), nor
 * started by any trial of this harness (they carry the run marker: a previous trial's server still shutting down after
 * its runner moved on is ours, not another run; it caused seven false "GPU busy" refusals in the Inkling run).
 */
export function foreignGpu(procs: Proc[], owned: ReadonlySet<number>, roots: ReadonlySet<number> = new Set(), ours: (pid: number) => boolean = carriesAnyMarker): Proc[] {
  const parent = new Map(procs.map((p) => [p.pid, p.ppid]));
  const descends = (pid: number): boolean => {
    for (let cur = parent.get(pid), hops = 0; cur !== undefined && cur > 1 && hops < 64; cur = parent.get(cur), hops++) {
      if (roots.has(cur) || owned.has(cur)) return true;
    }
    return false;
  };
  return gpuProcs(procs).filter((p) => !owned.has(p.pid) && !roots.has(p.pid) && !descends(p.pid) && !ours(p.pid));
}

export interface Preflight {
  ok: boolean;
  refusals: string[];
}

/**
 * `ownPids` are processes this harness started; anything else on the GPU is
 * someone else's run and a reason to refuse.
 */
export async function preflight(
  cfg: LoomConfig,
  probe: Probe,
  ownPids: ReadonlySet<number> = new Set(),
  roots: ReadonlySet<number> = new Set(),
  wait?: { sleep: (ms: number) => Promise<void>; stepS?: number; maxS?: number; waitHard?: boolean; onWait?: (refusals: string[]) => void },
): Promise<Preflight> {
  // With `wait`: a busy GPU or low memory with nobody else's process on the GPU is transient (our previous server
  // shutting down: a trial was refused 30 ms after the one before it ended, at 66% busy), so re-sample for up to
  // gpu.busyWaitS (or maxS) before refusing. Someone else's process or a marker file refuses at once, unless waitHard
  // (a queued trial waits its turn rather than being dropped).
  for (let waited = 0; ; waited += wait?.stepS ?? 5) {
    const r = await preflightOnce(cfg, probe, ownPids, roots);
    if (r.ok || !wait || (r.hard && !wait.waitHard) || waited >= (wait.maxS ?? cfg.gpu.busyWaitS)) return { ok: r.ok, refusals: r.refusals };
    if (waited === 0) wait.onWait?.(r.refusals);
    await wait.sleep((wait.stepS ?? 5) * 1000);
  }
}

/** Stop the gate orphans (gateOrphans) by pid: SIGTERM, then SIGKILL after 15 s; each one is an incident event. */
async function reapGateOrphans(cfg: LoomConfig, probe: Probe, sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))): Promise<void> {
  for (const p of gateOrphans(await probe.procs(), cfg.workspace, probe.cwdOf!)) {
    probe.kill!(p.pid, "SIGTERM");
    for (let i = 0; i < 30 && probe.alive?.(p.pid) !== false; i++) await sleep(500);
    const forced = probe.alive?.(p.pid) !== false;
    if (forced) probe.kill!(p.pid, "SIGKILL");
    const model = /--model=(\S+)/.exec(p.args)?.[1] ?? "?";
    emitEvent(cfg, "incident", `reaped a loom-serve a dead self-consistency gate left running: pid ${p.pid}, ${Math.round(p.etimes / 60)} min, ${model}${forced ? " (SIGKILL after 15 s)" : ""} (gpu.reapGateOrphans)`);
  }
}

async function preflightOnce(cfg: LoomConfig, probe: Probe, ownPids: ReadonlySet<number>, roots: ReadonlySet<number>): Promise<Preflight & { hard: boolean }> {
  await probe.refresh?.();
  if (cfg.gpu.reapGateOrphans && probe.kill && probe.cwdOf) await reapGateOrphans(cfg, probe);
  const refusals: string[] = [];
  const owner = markerOwner(cfg);
  for (const p of foreignGpu(await probe.procs(), ownPids, roots, (pid) => carriesAnyMarker(pid, owner))) {
    const mins = Math.round(p.etimes / 60);
    refusals.push(`${p.comm} (pid ${p.pid}, running ${mins} min) is using the GPU and is not ours; another run is in progress`);
  }
  for (const m of cfg.gpu.markers) {
    if (probe.exists(m)) refusals.push(`${m} exists: a qualify or finalize job owns the GPU`);
  }
  const hard = refusals.length > 0;
  const busy = probe.busy();
  if (busy.length && Math.max(...busy) >= cfg.gpu.busyPercent) {
    refusals.push(`GPU is ${Math.max(...busy)}% busy (limit ${cfg.gpu.busyPercent}%)`);
  }
  const avail = probe.memAvailableBytes();
  if (avail !== undefined && avail < cfg.memory.headroomGiB * 2 ** 30) {
    refusals.push(`only ${(avail / 2 ** 30).toFixed(1)} GiB of memory available (need ${cfg.memory.headroomGiB} GiB headroom; GPU memory is system RAM here)`);
  }
  return { ok: refusals.length === 0, refusals, hard };
}

/** Wait until the GPU is at or below `maxC`, or give up after `timeoutS`. */
export async function waitCool(
  probe: Probe,
  opts: { maxC: number; timeoutS: number },
  sleep: (ms: number) => Promise<void>,
  stepS = 10,
): Promise<{ ok: boolean; tempC?: number; waitedS: number }> {
  let waited = 0;
  for (;;) {
    const t = probe.tempC();
    if (t === undefined || t <= opts.maxC) return { ok: true, tempC: t, waitedS: waited };
    if (waited >= opts.timeoutS) return { ok: false, tempC: t, waitedS: waited };
    await sleep(stepS * 1000);
    waited += stepS;
  }
}

/** GPU processes that appeared after `before`. Not necessarily ours: see ourNewGpuProcs before stopping any. */
export function newGpuProcs(before: Proc[], after: Proc[]): Proc[] {
  const seen = new Set(before.map((p) => p.pid));
  return gpuProcs(after).filter((p) => !seen.has(p.pid));
}

/** Every command a trial starts carries this in its environment, so its servers can be told from anyone else's. */
export const RUN_MARKER = "LOOM_DISTRO_RUN";

/** Whether a process was started by any trial of this harness (Linux, from /proc; false where it cannot be read). */
export function carriesAnyMarker(pid: number, owner?: MarkerOwner): boolean {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").some((e) => e.startsWith(`${RUN_MARKER}=`) && markerIsOurs(e.slice(RUN_MARKER.length + 1), owner));
  } catch {
    return false;
  }
}

/** Whether a process carries the run marker (Linux, from /proc), or undefined where that cannot be read. */
export function carriesMarker(pid: number, value: string): boolean | undefined {
  try {
    return fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").includes(`${RUN_MARKER}=${value}`);
  } catch {
    return undefined;
  }
}

/** Processes started for a trial (any runner), by its marker prefix in /proc (Linux); empty where it cannot be read. */
export function markedPids(trial: string, owner?: MarkerOwner): number[] {
  let pids: string[] = [];
  try {
    pids = fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d));
  } catch {
    return [];
  }
  return pids.map(Number).filter((pid) => {
    try {
      return fs.readFileSync(`/proc/${pid}/environ`, "latin1").split("\0").some((e) => {
        const v = e.startsWith(`${RUN_MARKER}=`) ? e.slice(RUN_MARKER.length + 1) : undefined;
        if (v === undefined) return false;
        const bare = v.includes(":") ? v.slice(v.indexOf(":") + 1) : v;
        return bare.startsWith(`${trial}-`) && markerIsOurs(v, owner);
      });
    } catch {
      return false;
    }
  });
}

/** Whether `p` descends from `root` through the parent links in `procs`. */
export function descendsFrom(p: Proc, procs: Proc[], root: number): boolean {
  const by = new Map(procs.map((x) => [x.pid, x]));
  let cur: Proc | undefined = p;
  for (let i = 0; cur && i < 64; i++) {
    if (cur.ppid === root) return true;
    cur = by.get(cur.ppid);
  }
  return false;
}

/**
 * The new GPU processes this run started, and only those. A server that appeared meanwhile may be someone else's: a
 * calibration or profile job in the same workspace, another session's benchmark, a test suite. (A test trial's
 * cleanup once stopped a live run's calibration server this way.) The marker survives a server being orphaned, which
 * is when cleanup matters; where it cannot be read, only descendants of this process count.
 */
export function ourNewGpuProcs(before: Proc[], after: Proc[], marker: string, root = process.pid): Proc[] {
  return newGpuProcs(before, after).filter((p) => carriesMarker(p.pid, marker) ?? descendsFrom(p, after, root));
}
