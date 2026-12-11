/**
 * Memory admission for local jobs (jobs.admission; extensions/jobs.ts job_start).
 *
 * On this machine /tmp is RAM-backed tmpfs. On 2026-12-08 40 GB of stale agent scratch sat in it (/tmp/dev36_shoot
 * 16 GB, /tmp/q4_prep_globals 1.9 GB, ...), and the next big local job pushed the machine into systemd-oomd, which killed
 * the terminal scope with herdr and all three projects' agents. So before a local job starts: enough MemAvailable and a
 * /tmp under its limit, or the job is refused with the user's biggest /tmp entries named. The workspace's own scratch
 * (.loom-distro/tmp, the lanes' TMPDIR) is pruned of entries untouched for pruneTmpH; /tmp itself is never touched.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface AdmissionCfg {
  enabled: boolean;
  /** Refuse below this much MemAvailable (GiB). */
  minMemAvailableGiB: number;
  /** Refuse when /tmp is fuller than this (percent of its size). */
  maxTmpUsedPct: number;
  /** Remove entries of the workspace's .loom-distro/tmp untouched this many hours (0: never). */
  pruneTmpH: number;
  /** The RAM-backed directory to watch (default /tmp). */
  tmpDir: string;
}

export const DEFAULT_ADMISSION: AdmissionCfg = { enabled: true, minMemAvailableGiB: 16, maxTmpUsedPct: 50, pruneTmpH: 24, tmpDir: "/tmp" };

const GiB = 2 ** 30;

/** MemAvailable from /proc/meminfo text, in bytes (undefined when absent: not Linux). */
export function memAvailableBytes(meminfo: string): number | undefined {
  const m = meminfo.match(/^MemAvailable:\s+(\d+)\s*kB/m);
  return m ? Number(m[1]) * 1024 : undefined;
}

export interface AdmissionDeps {
  /** /proc/meminfo text (throws or "" when unavailable). */
  meminfo?: () => string;
  statfs?: (p: string) => { bsize: number; blocks: number; bfree: number };
  /** The user's biggest entries in `dir`, largest first, at most `n`. */
  biggest?: (dir: string, n: number) => Array<{ path: string; bytes: number }>;
}

export interface Admission {
  ok: boolean;
  memAvailableGiB?: number;
  tmpUsedPct?: number;
  error?: string;
}

const fmtGiB = (b: number) => `${(b / GiB).toFixed(1)} GiB`;

/** Whether a local job may start now; the refusal names what to clean. Unreadable sources never refuse. */
export function admitLocalJob(cfg: AdmissionCfg, deps: AdmissionDeps = {}): Admission {
  if (!cfg.enabled) return { ok: true };
  const tmpDir = cfg.tmpDir || "/tmp";
  let mem: number | undefined;
  try {
    mem = memAvailableBytes((deps.meminfo ?? (() => fs.readFileSync("/proc/meminfo", "utf-8")))());
  } catch {
    mem = undefined;
  }
  let usedPct: number | undefined;
  try {
    const st = (deps.statfs ?? ((p: string) => fs.statfsSync(p)))(tmpDir);
    if (Number(st.blocks) > 0) usedPct = (100 * (Number(st.blocks) - Number(st.bfree))) / Number(st.blocks);
  } catch {
    usedPct = undefined;
  }
  const why: string[] = [];
  if (mem !== undefined && mem < cfg.minMemAvailableGiB * GiB) why.push(`MemAvailable is ${fmtGiB(mem)} (< ${cfg.minMemAvailableGiB} GiB)`);
  if (usedPct !== undefined && usedPct > cfg.maxTmpUsedPct) why.push(`${tmpDir} (RAM-backed) is ${usedPct.toFixed(0)}% full (> ${cfg.maxTmpUsedPct}%)`);
  const base = { memAvailableGiB: mem === undefined ? undefined : mem / GiB, tmpUsedPct: usedPct };
  if (!why.length) return { ok: true, ...base };
  let big: Array<{ path: string; bytes: number }> = [];
  try {
    big = (deps.biggest ?? biggestOwned)(tmpDir, 5);
  } catch {
    big = [];
  }
  const list = big.length ? ` Your biggest entries in ${tmpDir}: ${big.map((b) => `${b.path} ${fmtGiB(b.bytes)}`).join(", ")}.` : "";
  return {
    ok: false,
    ...base,
    error: `${why.join("; ")}: a big local job now risks an OOM kill of the whole fleet (herdr and every agent, 2026-12-08).${list} Delete what is stale (scratch belongs in $TMPDIR, the workspace's .loom-distro/tmp), then start the job again; jobs.admission in loom-distro.json sets the limits.`,
  };
}

/** The current user's entries directly in `dir`, largest first (du -sxk, bounded to 20 s). */
export function biggestOwned(dir: string, n: number): Array<{ path: string; bytes: number }> {
  const uid = process.getuid?.();
  const mine = fs
    .readdirSync(dir)
    .map((e) => path.join(dir, e))
    .filter((p) => {
      try {
        return fs.lstatSync(p).uid === uid;
      } catch {
        return false;
      }
    });
  if (!mine.length) return [];
  const r = spawnSync("du", ["-sxk", "--", ...mine], { encoding: "utf-8", timeout: 20_000 });
  return String(r.stdout ?? "")
    .split("\n")
    .map((l) => l.match(/^(\d+)\s+(.+)$/))
    .filter((m): m is RegExpMatchArray => !!m)
    .map((m) => ({ path: m[2], bytes: Number(m[1]) * 1024 }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, n);
}

/** The newest mtime in a tree (ms), stopping early once one is newer than `after`. */
function newestMtime(p: string, after: number): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return 0;
  }
  let newest = st.mtimeMs;
  if (newest > after || !st.isDirectory()) return newest;
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(p);
  } catch {
    return newest;
  }
  for (const e of entries) {
    newest = Math.max(newest, newestMtime(path.join(p, e), after));
    if (newest > after) break;
  }
  return newest;
}

/**
 * Remove the entries of `dir` (the workspace's scratch) in which nothing changed for `maxAgeH` hours: a tree with any
 * newer file is kept whole. Only `dir`'s own entries; returns what was removed.
 */
export function pruneScratch(dir: string, maxAgeH: number, now = Date.now()): string[] {
  if (!(maxAgeH > 0)) return [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const cutoff = now - maxAgeH * 3_600_000;
  const removed: string[] = [];
  for (const e of entries) {
    const p = path.join(dir, e);
    if (newestMtime(p, cutoff) > cutoff) continue;
    try {
      fs.rmSync(p, { recursive: true, force: true });
      removed.push(p);
    } catch {
      // someone else's file, or busy: leave it
    }
  }
  return removed;
}
