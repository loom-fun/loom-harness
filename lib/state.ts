/**
 * The small mutable state the harness keeps so the model never has to: the
 * champion (last kept build), the targets, the budget clock, and what is running.
 * A JSON file beside the ledger. Updates take a lock, because the trial runner is
 * a separate process from the session that submits trials.
 */

import * as fs from "node:fs";
import * as path from "node:path";

export interface HarnessState {
  /** measuredOn: the box whose runner kept it (its metrics are that machine's numbers). perfExempt: an approved fix
   * kept although slower than its champion (lib/approval.ts). */
  champion?: { label: string; hash: string; commit?: string; env?: Record<string, string>; pkg?: string; pkgHash?: string; metrics: Record<string, number>; ts: string; measuredOn?: string; fastTrack?: { metric: string; lowPct: number; thresholdPct: number; pairs: number }; perfExempt?: { reason: string; deltas: string; approvedAt: string } };
  /** The last gate run on the champion (lib/championcheck.ts): which champion, which gate fingerprint, the verdict. */
  championCheck?: { label: string; gate: string; verdict: "pass" | "fail"; at: string; detail?: string };
  /** Fixes that passed the checks but were slower, waiting for the user's loom-pi approve/decline (lib/approval.ts). */
  pendingApproval?: Record<string, PendingApproval>;
  targets?: Record<string, number>;
  /** pausedMs: time spent paused; pausedAt: set while paused. Neither counts against the budget. */
  budget?: { startedAt: string; totalMin: number; pausedMs?: number; pausedAt?: string };
  /** A trial or job the agent is waiting on. */
  busy?: string;
  /** A timing-sensitive stage is running: CPU-heavy work by the agent would perturb it (the first of measuringAll). */
  measuring?: { trial: string; stage: string; since: string; detail?: string; at?: string };
  /** Standing rules added by this time are in the system prompt; later ones went out as messages (lib/prompt.ts). */
  rulesFoldedAt?: string;
  /** Every holder of the measuring hold (a trial, a calibration, a profile), by its own id: each clears only its own. */
  measuringAll?: Record<string, { trial: string; stage: string; since: string; detail?: string; at?: string }>;
  /** The harness code each long-lived process loaded, by role (lib/version.ts): session, runner, runner-<box>. */
  loaded?: Record<string, { version: string; at: string; pid: number }>;
  /** The worker's last loom_profile (time, and the trial count then): "profile first" when it is older than the last keep or 3 trials. */
  lastProfile?: { at: string; trialSeq: number; scenario: string };
  /** Why the trial runner refused to run trials (uncommitted harness code), so the event is raised once. */
  runnerDirty?: string;
  /** What each box runner is doing (lib/box.ts): its trial and stage. */
  /** at: the last progress update (a run started or ended), for the no-progress stall backstop. */
  boxes?: Record<string, { trial: string; stage?: string; since: string; detail?: string; at?: string }>;
  /** Package directories running trials use (theirs and the champion's they compare with): never collected. */
  pkgsInUse?: Record<string, string[]>;
  /** Main held by the strict quality gate (lib/numericgate.ts): the dev head that failed and the first failing release. */
  mainHold?: { devSha?: string; head: string; check: string; status: "fail" | "cannot"; firstBad?: string; detail: string; at: string };
  /** How the session was launched (model and flags), so loom-pi resume can start it again. */
  launch?: { dir: string; launcherArgs: string[]; model?: string; thinking?: string };
  /** High-value leads already reported as left untried (once each). */
  staleLeads?: string[];
  /** When the own-ideas policy review was raised (once). */
  policyReviewed?: string;
  trialSeq?: number;
  /** Largest gain (percent, better direction) of any kept change so far; a much larger one is re-measured. */
  largestKeptGainPct?: number;
  /** Compounded claimed gain per metric across kept changes, as a factor (1.08 = +8%), for the winner's-curse audit. */
  claimed?: Record<string, number>;
  /** The first champion's package and metrics: the frozen baseline the audit measures against. */
  baseline?: { label: string; pkg?: string; metrics: Record<string, number> };
  /** Kept changes since the last audit. */
  keepsSinceAudit?: number;
  /** Verify-once-per-promotion state (lib/promotion.ts, Item 1): last confirmed champion + unverified provisional keeps. */
  promotion?: {
    confirmed?: Champion;
    provisional: Array<{
      trial: string;
      commit: string;
      pkg?: string;
      pkgHash?: string;
      lever: string;
      keptAt: string;
      env?: Record<string, string>;
      envDiff?: { vs: string; set: Record<string, string>; removed: string[] };
      metrics?: Record<string, number>;
    }>;
    lastVerifiedAt?: string;
  };
}

export interface PendingApproval {
  /** needs-user (quality.needsUser): a measured win the user decides; default: a perf-exempt fix. */
  kind?: "perf-exempt" | "needs-user" | "numeric-gate";
  trial: string;
  lever: string;
  reason: string;
  deltas: string;
  /** The champion it was measured against: approval is refused once another champion was kept. */
  base: string;
  commit: string;
  /** HEAD when the trial was frozen: approving keeps only what the trial changed relative to it. */
  frozenHead?: string;
  hash: string;
  pkg: string;
  pkgHash?: string;
  metrics: Record<string, number>;
  measuredOn?: string;
  at: string;
}

const file = (stateDir: string) => path.join(stateDir, "state.json");

/** Set (or with no stage, clear) one holder's measuring hold; `measuring` shows a remaining holder. */
export function setMeasuring(s: HarnessState, id: string, stage: string | undefined, now = new Date(), detail?: string): void {
  const all = { ...(s.measuringAll ?? {}) };
  if (stage) all[id] = { trial: id, stage, since: all[id]?.stage === stage ? all[id].since : now.toISOString(), ...(detail ? { detail } : {}), at: now.toISOString() };
  else delete all[id];
  // A hold set before holders were tracked, by someone else, stays until its owner clears it.
  if (s.measuring && !s.measuringAll?.[s.measuring.trial] && s.measuring.trial !== id) all[s.measuring.trial] ??= s.measuring;
  const first = Object.values(all)[0];
  if (first) s.measuring = first;
  else delete s.measuring;
  if (Object.keys(all).length) s.measuringAll = all;
  else delete s.measuringAll;
}

/** Clear all active-trial markers for `trial` (local measuring/busy, any box slot, and pkgsInUse). */
export function clearTrialActivity(s: HarnessState, trial: string): void {
  setMeasuring(s, trial, undefined);
  if (s.busy && (s.busy === trial || s.busy.startsWith(`${trial} `))) delete s.busy;
  if (s.boxes) {
    for (const [box, b] of Object.entries(s.boxes)) {
      if (b.trial === trial) delete s.boxes[box];
    }
  }
  if (s.pkgsInUse) delete s.pkgsInUse[trial];
}

/**
 * The champion's numbers as progress: the baseline's, times each keep's gain measured against its predecessor in the
 * same session (`claimed`). Absolute numbers drift between sessions and machines (the Inkling champion t13, kept at
 * +1.09% over t1, read 6.8% below t1's number from an earlier session), so they are not compared across them. A metric
 * the baseline lacks, or that is not a speed (acceptance), is the champion's latest measured value. A metric a keep
 * did not measure (prefill, under a decode focus) carries forward.
 */
export function progressMetrics(st: HarnessState): Record<string, number> {
  const out: Record<string, number> = { ...(st.champion?.metrics ?? {}) };
  for (const [k, b] of Object.entries(st.baseline?.metrics ?? {})) {
    if (!/_tps$/.test(k) && k in out) continue;
    out[k] = b * (st.claimed?.[k] ?? 1);
  }
  return out;
}

export function readState(stateDir: string): HarnessState {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), "utf-8"));
  } catch {
    return {};
  }
}

export function writeState(stateDir: string, s: HarnessState): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const tmp = `${file(stateDir)}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 1));
  fs.renameSync(tmp, file(stateDir));
}

const sleepSync = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Run `fn` holding a directory lock. A lock older than `staleMs` (a crashed holder) is broken. */
export function withLock<T>(stateDir: string, fn: () => T, staleMs = 10_000): T {
  fs.mkdirSync(stateDir, { recursive: true });
  const lock = path.join(stateDir, "state.lock");
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      fs.mkdirSync(lock);
      break;
    } catch (e: any) {
      if (e.code !== "EEXIST") throw e;
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > staleMs) fs.rmSync(lock, { recursive: true, force: true });
      } catch {
        // gone already
      }
      if (Date.now() > deadline) throw new Error(`could not take ${lock} within 30s`);
      sleepSync(5);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lock, { recursive: true, force: true });
  }
}

export function updateState(stateDir: string, fn: (s: HarnessState) => void): HarnessState {
  return withLock(stateDir, () => {
    const s = readState(stateDir);
    fn(s);
    writeState(stateDir, s);
    return s;
  });
}

export function budgetLeftMin(s: HarnessState, now = Date.now()): number | undefined {
  if (!s.budget) return undefined;
  const paused = (s.budget.pausedMs ?? 0) + (s.budget.pausedAt ? now - Date.parse(s.budget.pausedAt) : 0);
  return s.budget.totalMin - (now - Date.parse(s.budget.startedAt) - paused) / 60000;
}
