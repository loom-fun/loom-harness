/**
 * Before/after machine-health check for measurement integrity (Prevention Part 4 / GENERALIZE.md).
 * Self-contained, directly importable by both loom-distro and loom-lite.
 *
 * Detects contaminated measurements caused by foreign GPU processes, hot starts, or clock throttling
 * between the start (`before`) and end (`after`) of a timed run.
 */

import { findBox } from "./box.ts";
import type { LoomConfig } from "./config.ts";
import type { Runner } from "./exec.ts";

export interface ForeignGpuProc {
  pid: number;
  cmd: string;
}

export interface MachineHealthSnapshot {
  at: string;
  tempC?: number;
  gfxClkMHz?: number;
  gpuBusyPct?: number;
  foreignProcs: ForeignGpuProc[];
}

export interface HealthThresholds {
  /** Max allowed start temperature in C (default 60). */
  maxStartC?: number;
  /** Max allowed end temperature in C before flagging thermal throttle (default 95). */
  maxEndC?: number;
  /** Max allowed relative gfxclk drop from before -> after, in percent (default 10). */
  maxClockDropPct?: number;
  /** Optional minimum acceptable gfxclk in MHz. */
  minClkMHz?: number;
}

export interface HealthVerdict {
  ok: boolean;
  contaminated: boolean;
  reasons: string[];
  before: MachineHealthSnapshot;
  after: MachineHealthSnapshot;
}

const sq = (s: string) => `'${String(s).replace(/'/g, "'\\''")}'`;

/**
 * Compact Linux read-only probe emitting a single JSON object with tempC, gfxClkMHz, gpuBusyPct, and foreignProcs.
 * Processes matching `excludeTag` in `LOOM_PROC_TAGS` or listed in `excludePids` are ignored as our own.
 */
export function healthProbeScript(opts: { procPattern?: string; excludeTag?: string; excludePids?: number[] } = {}): string {
  const pat = opts.procPattern ?? "loom-serve|llama-server|loom-test|loom-run";
  const exTag = opts.excludeTag ?? "";
  const exPids = (opts.excludePids ?? []).join(",");
  return `python3 -c ${sq(`
import glob, json, os, re, time
from pathlib import Path
pat = re.compile(${JSON.stringify(pat)})
ex_tag = ${JSON.stringify(exTag)}
ex_pids = {int(x) for x in ${JSON.stringify(exPids)}.split(",") if x.strip().isdigit()}
ex_pids.add(os.getpid())
def read_num(paths, scale=1.0):
    for p in sorted(glob.glob(paths)):
        try:
            t = Path(p).read_text().strip()
            m = re.search(r"(\\d+)(?:\\s*Mhz)?\\s*\\*", t, re.I) or re.search(r"(\\d+)", t)
            if m: return round(int(m.group(1)) / scale, 2)
        except OSError:
            pass
    return None
temp = read_num("/sys/class/drm/card*/device/hwmon/hwmon*/temp1_input", 1000.0)
clk = read_num("/sys/class/drm/card*/device/pp_dpm_sclk", 1.0)
busy = read_num("/sys/class/drm/card*/device/gpu_busy_percent", 1.0)
foreign = []
if pat.pattern:
    for p in glob.glob("/proc/[0-9]*/cmdline"):
        try:
            pid = int(p.split("/")[2])
            if pid in ex_pids: continue
            cmd = Path(p).read_bytes().replace(b"\\x00", b" ").decode("utf-8", "ignore").strip()
            if not cmd or not pat.search(cmd): continue
            if ex_tag:
                try:
                    env = Path(f"/proc/{pid}/environ").read_bytes().decode("utf-8", "ignore")
                    if f"LOOM_PROC_TAGS=" in env and ex_tag in env:
                        continue
                except OSError:
                    pass
            foreign.append({"pid": pid, "cmd": cmd[:140]})
        except OSError:
            continue
print(json.dumps({"at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()), "tempC": temp, "gfxClkMHz": clk, "gpuBusyPct": busy, "foreignProcs": foreign}))
`)}`;
}

/** Parse the JSON line emitted by `healthProbeScript()`. */
export function parseHealthSnapshot(stdout: string): MachineHealthSnapshot {
  const lines = stdout.trim().split("\n").reverse();
  for (const l of lines) {
    const s = l.trim();
    if (!s.startsWith("{") || !s.endsWith("}")) continue;
    try {
      const o = JSON.parse(s);
      return {
        at: typeof o.at === "string" ? o.at : new Date().toISOString(),
        ...(typeof o.tempC === "number" ? { tempC: o.tempC } : {}),
        ...(typeof o.gfxClkMHz === "number" ? { gfxClkMHz: o.gfxClkMHz } : {}),
        ...(typeof o.gpuBusyPct === "number" ? { gpuBusyPct: o.gpuBusyPct } : {}),
        foreignProcs: Array.isArray(o.foreignProcs) ? o.foreignProcs : [],
      };
    } catch {
      // continue
    }
  }
  return { at: new Date().toISOString(), foreignProcs: [] };
}

/** Compare before/after snapshots and flag any contamination (foreign GPU procs, hot start, thermal/clock throttle). */
export function checkMachineHealth(
  before: MachineHealthSnapshot,
  after: MachineHealthSnapshot,
  thresholds: HealthThresholds = {},
): HealthVerdict {
  const maxStartC = thresholds.maxStartC ?? 60;
  const maxEndC = thresholds.maxEndC ?? 95;
  const maxClockDropPct = thresholds.maxClockDropPct ?? 10;
  const reasons: string[] = [];

  if (before.foreignProcs.length) {
    reasons.push(`foreign GPU proc(s) present before run: ${before.foreignProcs.map((p) => `${p.pid}:${p.cmd.slice(0, 50)}`).join(", ")}`);
  }
  if (after.foreignProcs.length) {
    reasons.push(`foreign GPU proc(s) present after run: ${after.foreignProcs.map((p) => `${p.pid}:${p.cmd.slice(0, 50)}`).join(", ")}`);
  }
  if (maxStartC > 0 && before.tempC !== undefined && before.tempC > maxStartC) {
    reasons.push(`hot start: ${before.tempC.toFixed(1)}C > ${maxStartC}C`);
  }
  if (maxEndC > 0 && after.tempC !== undefined && after.tempC > maxEndC) {
    reasons.push(`overheated end: ${after.tempC.toFixed(1)}C > ${maxEndC}C`);
  }
  if (before.gfxClkMHz && after.gfxClkMHz && before.gfxClkMHz > 0) {
    const dropPct = ((before.gfxClkMHz - after.gfxClkMHz) / before.gfxClkMHz) * 100;
    if (dropPct > maxClockDropPct) {
      reasons.push(`gfxclk throttled: ${before.gfxClkMHz} -> ${after.gfxClkMHz} MHz (-${dropPct.toFixed(1)}% > ${maxClockDropPct}%)`);
    }
  }
  if (thresholds.minClkMHz && after.gfxClkMHz !== undefined && after.gfxClkMHz < thresholds.minClkMHz) {
    reasons.push(`low gfxclk: ${after.gfxClkMHz} MHz < ${thresholds.minClkMHz} MHz`);
  }
  return { ok: reasons.length === 0, contaminated: reasons.length > 0, reasons, before, after };
}

/** Run the health probe locally or on a configured box over SSH. */
export async function probeMachineHealth(
  run: Runner,
  opts: { cfg?: LoomConfig; boxName?: string; procPattern?: string; excludeTag?: string; excludePids?: number[] } = {},
): Promise<MachineHealthSnapshot> {
  const script = healthProbeScript({ procPattern: opts.procPattern, excludeTag: opts.excludeTag, excludePids: opts.excludePids });
  if (opts.cfg && opts.boxName) {
    const box = findBox(opts.cfg, opts.boxName);
    const r = await run(box.sshBin, [...box.sshArgs, box.host, script], { timeoutMs: 20_000 });
    return parseHealthSnapshot(r.stdout);
  }
  const r = await run("bash", ["-c", script], { timeoutMs: 20_000, memoryMax: false });
  return parseHealthSnapshot(r.stdout);
}
