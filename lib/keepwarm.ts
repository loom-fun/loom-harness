/**
 * ETA-bounded keep-warm (docs/redesign-2026-11-25.md F4.5, user-approved 2026-11-25). pi 1.5 has its own cache warmer
 * (core/cache-warmer.js): with the `cacheWarming` setting on and a model whose `promptCache` lifetime is known, it
 * replays the worker's last request through pi's model runtime (same auth, context and reasoning effort; output capped)
 * at 90% of that lifetime, and asks extensions before each refresh (`cache_warming_decision`). Idle, pi assumes a 15%
 * chance the worker continues before the entry expires, so on its own it stops. The harness knows better: while the
 * worker waits for a trial or job that ends within keepWarm.maxWaitMin, it will continue, so warming pays.
 *
 * Measured on an OpenAI-compatible gateway (146k prefix): refreshes every 45 s at the worker's own reasoning effort hit
 * 7 of 7, and the following real request hit too; 90 s low-effort pings missed 4 of 5. A hit costs ~$0.028, a miss
 * ~$0.44: worth it while the wait is under ~15 refreshes.
 *
 * Pure parts here (the wait's ETA, refresh hits, the decision); extensions/keepwarm.ts answers pi's question.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type JobStatus, jobDurationS, jobStem } from "./jobs.ts";

export interface KeepWarmCfg {
  enabled: boolean;
  /** Warm only while the first awaited trial or job ends within this many minutes. */
  maxWaitMin: number;
  /** At most this many refreshes per wait (a wait ends when the worker starts a run). */
  maxWarms: number;
  /** Refreshes that missed the cache over this share (after minWarms) turn keep-warm off for the session. */
  maxMissPct: number;
  minWarms: number;
}

/**
 * Minutes until the first thing the worker waits on ends: a running trial (typical trial time minus its time so far,
 * from its running/ file's mtime), or one of its own running jobs (median of earlier jobs of the same name). Undefined
 * when it waits on nothing; Infinity when it waits on something with no estimate.
 */
export function waitEtaMin(stateDir: string, typicalTrialMin: number | undefined, jobsDir: string, jobs: JobStatus[], now = Date.now()): number | undefined {
  const etas: number[] = [];
  let unknown = false;
  const runDir = path.join(stateDir, "running");
  let files: string[] = [];
  try {
    files = fs.readdirSync(runDir).filter((f) => f.endsWith(".json"));
  } catch {
    // nothing running
  }
  for (const f of files) {
    if (typicalTrialMin === undefined) unknown = true;
    else etas.push(typicalTrialMin - (now - fs.statSync(path.join(runDir, f)).mtimeMs) / 60_000);
  }
  for (const j of jobs.filter((x) => x.state === "running")) {
    const ds = jobs.filter((x) => x !== j && x.state === "done" && jobStem(x.name) === jobStem(j.name)).map((x) => jobDurationS(jobsDir, x)).filter((x): x is number => !!x && x > 0).sort((a, b) => a - b);
    if (!ds.length) unknown = true;
    else etas.push((ds[Math.floor(ds.length / 2)] - j.seconds) / 60);
  }
  if (etas.length) return Math.max(0, Math.min(...etas));
  return unknown ? Infinity : undefined;
}

/** pi's persisted cache_warm usage entries: refreshes, and those that missed (under half the prompt read from cache). */
export function warmStats(entries: unknown[]): { warms: number; misses: number } {
  let warms = 0;
  let misses = 0;
  for (const e of entries as any[]) {
    if (e?.type !== "usage" || e.kind !== "cache_warm") continue;
    warms++;
    const u = e.usage ?? {};
    const prompt = (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
    if (!(prompt > 0) || (u.cacheRead ?? 0) < prompt / 2) misses++;
  }
  return { warms, misses };
}

export interface WarmState {
  pending: boolean;
  /** waitEtaMin: undefined waits on nothing; Infinity has no estimate. */
  etaMin: number | undefined;
  warmsThisWait: number;
  warms: number;
  misses: number;
}

export function decideWarm(c: KeepWarmCfg, s: WarmState): { action: "warm" | "stop"; why: string } {
  if (s.warms >= c.minWarms && (100 * s.misses) / s.warms > c.maxMissPct) return { action: "stop", why: `${s.misses} of ${s.warms} refreshes missed the cache (over ${c.maxMissPct}%): keep-warm is off for this session` };
  if (s.pending) return { action: "stop", why: "a message is about to start the worker" };
  if (s.etaMin === undefined) return { action: "stop", why: "not waiting on a trial or job" };
  if (!(s.etaMin <= c.maxWaitMin)) return { action: "stop", why: s.etaMin === Infinity ? "the wait has no estimate" : `the wait ends in ~${Math.round(s.etaMin)} min, over ${c.maxWaitMin}: a miss is cheaper` };
  if (s.warmsThisWait >= c.maxWarms) return { action: "stop", why: `${c.maxWarms} refreshes for this wait` };
  return { action: "warm", why: `the wait ends in ~${Math.max(0, Math.round(s.etaMin))} min` };
}
