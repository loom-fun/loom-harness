/**
 * Warm A/B: both arms' servers stay up for the whole perf stage, and each paired run measures one of them, so a
 * round does not pay two server starts (about 12 s of a 25 s decode run on Inkling). The perf command starts a
 * server with `--serve` (exactly the settings a measuring run uses) and measures an existing one when
 * LOOM_PERF_URL is set (scripts/loom/perf_decode.py). Requests go to one server at a time, so the idle one does not
 * compete for bandwidth; whether the floor moves with both resident is what an A/A with measure.warm on shows.
 *
 * Memory: GPU memory is system RAM here. The second server starts only if, after the first, what is available
 * still covers what the first one took plus the configured headroom.
 */

import { type ChildProcess, spawn } from "node:child_process";
import type { LoomConfig } from "./config.ts";
import { isWindows, shell } from "./platform.ts";

/**
 * Scoped warm A/B predicate for the `perf`/`confirm` stage.
 * - Never enables warm for `perf_longproxy.py` (longproxy is noisier with resident warm servers, zero saving).
 * - Never enables warm for `--part c2/c4/c8` or `--part decode/prefill` unless `measure.warm` is explicitly true.
 * - Enables warm when `measure.warm === true` OR `focus` is in `measure.warmFocus` (e.g. pure 32k/64k `long32k`).
 */
export function warmEnabledForPerf(cfg: Pick<LoomConfig, "measure">, focus: string | undefined, perfCmd: string): boolean {
  if (/perf_longproxy\.py/.test(perfCmd)) return false;
  if (cfg.measure.warm) return true;
  return Boolean(focus && cfg.measure.warmFocus?.includes(focus));
}

/**
 * Scoped warm A/B predicate for a guard regime.
 * - Never enables warm for `perf_longproxy.py`, `c2`/`c4`/`c8`, `--depth 0`, `--heldout`, or greedy tripwires.
 * - Enables warm ONLY when `guard.name` is explicitly listed in `measure.warmGuards` (e.g. `["long"]` for 32k/64k).
 */
export function warmEnabledForGuard(cfg: Pick<LoomConfig, "measure">, guard: { name: string; command: string; blind?: boolean }): boolean {
  if (guard.blind) return false;
  if (/perf_longproxy\.py|--part\s+c[248]\b|--depth\s+0\b|--heldout\b/.test(guard.command)) return false;
  return Boolean(cfg.measure.warmGuards?.includes(guard.name));
}

export interface WarmServer {
  url: string;
  stop(): Promise<void>;
}

/** Start `cmd` (a perf command with --serve) and wait for its {"url"} line. */
export function startWarm(cmd: string, o: { cwd: string; env: Record<string, string>; readyTimeoutMs?: number }): Promise<WarmServer> {
  const [prog, args] = shell(cmd);
  const child = spawn(prog, args, { cwd: o.cwd, env: { ...process.env, ...o.env }, stdio: ["pipe", "pipe", "pipe"], detached: !isWindows(), windowsHide: true });
  child.stdin!.on("error", () => {});
  let out = "";
  let err = "";
  child.stderr!.on("data", (b) => {
    err = (err + b).slice(-3000);
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      void stop(child).then(() => reject(new Error(`the warm server was not ready after ${(o.readyTimeoutMs ?? 900_000) / 1000}s: ${err.slice(-400)}`)));
    }, o.readyTimeoutMs ?? 900_000);
    child.stdout!.on("data", (b) => {
      out += b;
      for (const line of out.split("\n")) {
        try {
          const j = JSON.parse(line);
          if (typeof j?.url === "string") {
            clearTimeout(timer);
            resolve({ url: j.url, stop: () => stop(child) });
            return;
          }
        } catch {
          // not the ready line
        }
      }
    });
    child.on("exit", (code) => {
      clearTimeout(timer);
      // Out of GPU memory (a box with a small VRAM carve-out cannot hold two models) says so plainly.
      const why = /RESOURCE_EXHAUSTED/.test(err) ? "the GPU has no memory for it (RESOURCE_EXHAUSTED)" : err.slice(-400);
      reject(new Error(`the warm server exited (${code}) before it was ready: ${why}`));
    });
  });
}

/** Close its stdin (it stops its server and exits); if it does not, terminate its process group. */
async function stop(child: ChildProcess, graceMs = 45_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((res) => child.once("exit", () => res()));
  const within = (ms: number) => Promise.race([exited.then(() => true), new Promise<boolean>((res) => setTimeout(() => res(false), ms).unref())]);
  child.stdin!.end();
  if (await within(graceMs)) return;
  try {
    if (isWindows()) spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
    else process.kill(-child.pid!, "SIGTERM");
  } catch {
    // already gone
  }
  if (await within(10_000)) return;
  try {
    if (!isWindows()) process.kill(-child.pid!, "SIGKILL");
  } catch {
    // already gone
  }
}

export interface WarmPair {
  urls: { champ: string; trial: string };
  close(): Promise<void>;
  /** What the first server took, for the stage's detail. */
  tookGiB?: number;
}

/**
 * Start the champion's server, check memory, then the candidate's. Returns why not (and leaves nothing running)
 * when either fails or memory is short, so the caller can measure cold instead.
 */
export async function openWarmPair(o: {
  serveCmd: (arm: "champ" | "trial") => string;
  cwd: string;
  env: Record<string, string>;
  memAvailable: () => Promise<number | undefined>;
  headroomGiB: number;
  readyTimeoutMs?: number;
}): Promise<{ ok: true; pair: WarmPair } | { ok: false; detail: string }> {
  const started: WarmServer[] = [];
  const closeAll = () => Promise.all(started.map((s) => s.stop())).then(() => {});
  try {
    const before = await o.memAvailable();
    const a = await startWarm(o.serveCmd("champ"), o);
    started.push(a);
    const after = await o.memAvailable();
    let tookGiB: number | undefined;
    if (before !== undefined && after !== undefined) {
      const took = Math.max(0, before - after);
      tookGiB = took / 2 ** 30;
      if (after - took < o.headroomGiB * 2 ** 30) {
        await closeAll();
        return { ok: false, detail: `not enough memory for two servers: the first took ${tookGiB.toFixed(1)} GiB and ${(after / 2 ** 30).toFixed(1)} GiB is left (headroom ${o.headroomGiB} GiB)` };
      }
    }
    const b = await startWarm(o.serveCmd("trial"), o);
    started.push(b);
    return { ok: true, pair: { urls: { champ: a.url, trial: b.url }, close: closeAll, tookGiB } };
  } catch (e) {
    await closeAll();
    return { ok: false, detail: (e as Error).message };
  }
}
