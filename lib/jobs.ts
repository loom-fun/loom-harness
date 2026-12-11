/**
 * Background jobs that survive the agent's turn and a pi restart.
 *
 * A job is `bash -c <cmd>` in its own process group, output to a log file, and
 * an exit-code file written when it ends. Nothing is held open by a pipe (a
 * server restarted by a script inside a job cannot keep a `| tail` alive
 * forever, which hung qualify.sh in weaver's trials). State is plain files, so
 * `status` works from any process. A job is only ever stopped by name from this
 * store: the harness never kills by process name.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { reapRemoteTagsForJob } from "./box.ts";
import { DEFAULT_MEMORY_MAX, scopedShellLine } from "./memcap.ts";
import { REAP_SH, TAG_VAR, killTagged, newTag, tagValue } from "./proctag.ts";
import { tailText } from "./exec.ts";

export interface JobMeta {
  name: string;
  cmd: string;
  cwd: string;
  pid: number;
  startedAt: string;
  memMaxGiB?: number;
  memoryMax?: string;
  /** A GPU or box job: its end frees a GPU (lib/jobcoalesce.ts never holds its completion). */
  gpu?: boolean;
  /** Its process tag (lib/proctag.ts). */
  tag?: string;
  /** A box-run's phases so far (queued, acquired, released, the run's own markers; lib/boxruns.ts). */
  phases?: Record<string, string>;
}

export type JobState = "running" | "done" | "failed" | "lost" | "unknown";

export interface JobStatus extends JobMeta {
  state: JobState;
  exitCode?: number;
  seconds: number;
}

const safe = (name: string) => {
  if (!/^[\w.-]{1,64}$/.test(name)) throw new Error(`job name must match [\\w.-]{1,64}: ${name}`);
  return name;
};

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e: any) {
    return e.code === "EPERM";
  }
};

export interface TmpSpaceCheck {
  ok: boolean;
  freeGiB: number;
  totalGiB: number;
  warn?: string;
  error?: string;
}

/**
 * Check available space on `/tmp` (typically RAM-backed tmpfs on Linux) before starting local jobs.
 * Refuses below `minFreeGiB` (default 8 GiB) and warns below `warnFreeGiB` (default 16 GiB).
 */
export function checkTmpSpace(opts: {
  dir?: string;
  minFreeGiB?: number;
  warnFreeGiB?: number;
  statfs?: (p: string) => { bsize: number; bavail: number; blocks: number };
} = {}): TmpSpaceCheck {
  const dir = opts.dir ?? "/tmp";
  const minFree = opts.minFreeGiB ?? 8;
  const warnFree = opts.warnFreeGiB ?? Math.max(minFree * 2, 16);
  try {
    const st = opts.statfs ? opts.statfs(dir) : fs.statfsSync(dir);
    const freeGiB = (Number(st.bavail) * Number(st.bsize)) / 2 ** 30;
    const totalGiB = (Number(st.blocks) * Number(st.bsize)) / 2 ** 30;
    if (freeGiB < minFree) {
      return {
        ok: false,
        freeGiB,
        totalGiB,
        error: `${dir} has only ${freeGiB.toFixed(1)} GiB free (< ${minFree} GiB minimum; ${totalGiB.toFixed(0)} GiB total). Clean ${dir} or use disk-backed scratch ($TMPDIR / $LOOM_SCRATCH_DIR) before starting local jobs.`,
      };
    }
    const warn =
      freeGiB < warnFree
        ? `WARNING: ${dir} has only ${freeGiB.toFixed(1)} GiB free (warn < ${warnFree} GiB); write scratch packages/microbenches to disk-backed $TMPDIR / $LOOM_SCRATCH_DIR.`
        : undefined;
    return { ok: true, freeGiB, totalGiB, ...(warn ? { warn } : {}) };
  } catch {
    return { ok: true, freeGiB: Number.POSITIVE_INFINITY, totalGiB: Number.POSITIVE_INFINITY };
  }
}

export class JobStore {
  readonly dir: string;
  private readonly now: () => number;
  private readonly defaultMemMax: number | string | false;

  constructor(dir: string, now: () => number = Date.now, defaultMemMax: number | string | false = DEFAULT_MEMORY_MAX) {
    this.dir = dir;
    this.now = now;
    this.defaultMemMax = defaultMemMax;
    fs.mkdirSync(dir, { recursive: true });
  }

  private f = (name: string, ext: string) => path.join(this.dir, `${safe(name)}.${ext}`);

  start(opts: { name: string; cmd: string; cwd: string; env?: Record<string, string>; memMaxGiB?: number; memoryMax?: number | string | false; systemdRun?: boolean; gpu?: boolean; scratchDir?: string }): JobMeta {
    const { name } = opts;
    const existing = this.status(name);
    if (existing && existing.state === "running") throw new Error(`job ${name} is already running (pid ${existing.pid})`);
    for (const ext of ["exit", "log", "meta"]) fs.rmSync(this.f(name, ext), { force: true });
    const log = fs.openSync(this.f(name, "log"), "a");
    const exitFile = this.f(name, "exit");
    // Cap every local job on Linux inside a systemd user scope (default 24G, MemorySwapMax=0, oom_score_adj=1000).
    // Keep the tiny outer exit-code writer + LOOM_PROC_TAGS reaper outside the scope so:
    //  (a) cgroup OOM kill still records exit 137 cleanly, and
    //  (b) any orphaned descendant started in a new session (setsid / start_new_session, e.g. loom-serve)
    //      is reaped automatically at job end (SIGTERM -> 5s grace -> SIGKILL), with zero sleep on clean exits.
    const cap = opts.systemdRun === false ? false : (opts.memMaxGiB !== undefined ? opts.memMaxGiB : (opts.memoryMax !== undefined ? opts.memoryMax : this.defaultMemMax));
    const tag = newTag(`job-${name}`);
    const env = { ...process.env, ...opts.env } as Record<string, string | undefined>;
    if (opts.scratchDir) {
      fs.mkdirSync(opts.scratchDir, { recursive: true });
      if (!opts.env?.TMPDIR) env.TMPDIR = opts.scratchDir;
      if (!opts.env?.LOOM_SCRATCH_DIR) env.LOOM_SCRATCH_DIR = opts.scratchDir;
    }
    const taggedVal = tagValue(env, tag);
    const taggedCmd = `export ${TAG_VAR}=${JSON.stringify(taggedVal)}\n${opts.cmd}`;
    const scoped = scopedShellLine(taggedCmd, { memoryMax: cap });
    const reapAtExit =
      process.platform === "linux"
        ? `${REAP_SH}\nif reap_any; then\n  reap TERM\n  for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do\n    reap_any || break\n    sleep 0.25\n  done\n  reap KILL\nfi`
        : "";
    const script = `${scoped.line}\n__c=$?\n${reapAtExit}\necho $__c > "${exitFile}.tmp" && mv "${exitFile}.tmp" "${exitFile}"\nexit $__c`;
    const argv = ["bash", "-c", script];
    const child = spawn(argv[0], argv.slice(1), {
      cwd: opts.cwd,
      env: { ...env, LOOM_REAP_TAG: tag } as NodeJS.ProcessEnv,
      detached: true,
      stdio: ["ignore", log, log],
    });
    child.unref();
    fs.closeSync(log);
    const meta: JobMeta = {
      name,
      cmd: opts.cmd,
      cwd: opts.cwd,
      pid: child.pid!,
      startedAt: new Date(this.now()).toISOString(),
      memMaxGiB: opts.memMaxGiB,
      ...(scoped.memoryMax ? { memoryMax: scoped.memoryMax } : {}),
      ...(opts.gpu ? { gpu: true } : {}),
      tag,
    };
    fs.writeFileSync(this.f(name, "meta"), JSON.stringify(meta));
    return meta;
  }

  status(name: string): JobStatus | undefined {
    let meta: JobMeta;
    try {
      meta = JSON.parse(fs.readFileSync(this.f(name, "meta"), "utf-8"));
    } catch {
      return undefined;
    }
    const seconds = Math.max(0, (this.now() - Date.parse(meta.startedAt)) / 1000);
    let exitCode: number | undefined;
    try {
      exitCode = Number(fs.readFileSync(this.f(name, "exit"), "utf-8").trim());
    } catch {
      // no exit file yet
    }
    if (exitCode !== undefined) return { ...meta, state: exitCode === 0 ? "done" : "failed", exitCode, seconds };
    return { ...meta, state: alive(meta.pid) ? "running" : "lost", seconds };
  }

  list(): JobStatus[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir).filter((f) => f.endsWith(".meta")).map((f) => f.slice(0, -5));
    } catch {
      // empty store
    }
    return names.map((n) => this.status(n)).filter((s): s is JobStatus => !!s);
  }

  tail(name: string, maxChars = 2000): string {
    try {
      return tailText(fs.readFileSync(this.f(name, "log"), "utf-8"), maxChars);
    } catch {
      return "";
    }
  }

  head(name: string, maxChars = 2000): string {
    try {
      const t = fs.readFileSync(this.f(name, "log"), "utf-8");
      return t.length > maxChars ? `${t.slice(0, maxChars)}\n[... ${t.length - maxChars} more characters in the log]` : t;
    } catch {
      return "";
    }
  }

  /**
   * SIGTERM the job's process group, then SIGKILL if it ignores that; then every process still carrying the job's tag
   * (servers it started in their own session). Returns false if it was not running.
   */
  async stop(name: string, graceMs = 5000): Promise<boolean> {
    const st = this.status(name);
    if (!st || st.state !== "running") return false;
    try {
      process.kill(-st.pid, "SIGTERM");
    } catch {
      process.kill(st.pid, "SIGTERM");
    }
    const until = this.now() + graceMs;
    while (alive(st.pid) && this.now() < until) await new Promise((r) => setTimeout(r, 50));
    if (alive(st.pid)) {
      try {
        process.kill(-st.pid, "SIGKILL");
      } catch {
        process.kill(st.pid, "SIGKILL");
      }
    }
    await killTagged(st.tag, graceMs);
    // Backup remote reap: if this stopped job had active box-exec commands that did not exit cleanly, reap their tags on the boxes.
    reapRemoteTagsForJob(path.dirname(this.dir), st.tag);
    fs.writeFileSync(this.f(name, "exit"), "143\n");
    return true;
  }

  /** A finished job the agent already saw (job_status): its completion is not announced again. */
  markAnnounced(name: string): void {
    const s = this.status(name);
    if (!s || s.state === "running") return;
    const seenFile = path.join(this.dir, ".announced");
    let seen: string[] = [];
    try {
      seen = JSON.parse(fs.readFileSync(seenFile, "utf-8"));
    } catch {
      // first one
    }
    if (!seen.includes(`${s.name}@${s.startedAt}`)) fs.writeFileSync(seenFile, JSON.stringify([...seen, `${s.name}@${s.startedAt}`]));
  }

  /** Jobs that finished since the last call, so the agent can be told once. */
  takeFinished(): JobStatus[] {
    const seenFile = path.join(this.dir, ".announced");
    let seen = new Set<string>();
    try {
      seen = new Set(JSON.parse(fs.readFileSync(seenFile, "utf-8")));
    } catch {
      // first call
    }
    const fresh = this.list().filter((s) => s.state !== "running" && !seen.has(`${s.name}@${s.startedAt}`));
    for (const s of fresh) seen.add(`${s.name}@${s.startedAt}`);
    if (fresh.length) fs.writeFileSync(seenFile, JSON.stringify([...seen]));
    return fresh;
  }
}

/** How long a finished job ran (its exit file's time), in seconds. */
export function jobDurationS(dir: string, s: JobStatus): number | undefined {
  if (s.state === "running") return undefined;
  try {
    return (fs.statSync(path.join(dir, `${s.name}.exit`)).mtimeMs - Date.parse(s.startedAt)) / 1000;
  } catch {
    return undefined;
  }
}

/** The name without a trailing run number or date (bench-3, sweep_20261124): jobs that do the same work. */
export const jobStem = (name: string) => name.replace(/[-_.]?\d+$/, "");

/** Durations of earlier finished jobs with the same stem, sorted (seconds). */
const earlierDurationsS = (dir: string, all: JobStatus[], s: JobStatus): number[] =>
  all.filter((j) => j !== s && jobStem(j.name) === jobStem(s.name) && j.state === "done").map((j) => jobDurationS(dir, j)).filter((x): x is number => x !== undefined && x > 0).sort((a, b) => a - b);

/** The median of earlier finished jobs with the same stem (seconds), if there are any. */
export function jobMedianS(dir: string, all: JobStatus[], s: JobStatus): number | undefined {
  const ds = earlierDurationsS(dir, all, s);
  return ds.length ? ds[Math.floor(ds.length / 2)] : undefined;
}

/**
 * A running job's expected time left, from earlier finished jobs with the same stem (their median duration). The
 * agent polled job_status 43 times in one run; the answer says how long, and that it will be told.
 */
export function jobEta(dir: string, all: JobStatus[], s: JobStatus): string {
  const ds = earlierDurationsS(dir, all, s);
  const told = "you are told when it finishes: polling does not make it faster; do other work meanwhile";
  if (!ds.length) return `${told} (no earlier ${jobStem(s.name)} job to estimate from)`;
  const median = ds[Math.floor(ds.length / 2)];
  const left = median - s.seconds;
  return `${left > 0 ? `about ${Math.max(1, Math.round(left / 60))} min left` : `past the usual ${Math.round(median / 60)} min`} (median of ${ds.length} earlier ${jobStem(s.name)} job${ds.length > 1 ? "s" : ""}); ${told}`;
}

export function formatJob(s: JobStatus): string {
  const m = Math.floor(s.seconds / 60);
  const t = m >= 1 ? `${m}m${Math.round(s.seconds % 60)}s` : `${Math.round(s.seconds)}s`;
  return `${s.name}: ${s.state}${s.exitCode !== undefined ? ` (exit ${s.exitCode})` : ""} after ${t}`;
}

/**
 * Filter jobs for `job_status` with no name: keep ALL running jobs plus at most the `maxFinished` (default 15)
 * most recently started/finished completed jobs so long runs never dump hundreds of historical jobs into context.
 */
export function selectJobsForStatus(all: JobStatus[], maxFinished = 15): { shown: JobStatus[]; omittedFinished: number } {
  const running = all.filter((j) => j.state === "running");
  const finished = all
    .filter((j) => j.state !== "running")
    .sort((a, b) => Date.parse(b.endedAt ?? b.startedAt ?? "") - Date.parse(a.endedAt ?? a.startedAt ?? ""));
  const keptFinished = finished.slice(0, Math.max(0, maxFinished));
  return { shown: [...running, ...keptFinished], omittedFinished: Math.max(0, finished.length - keptFinished.length) };
}
