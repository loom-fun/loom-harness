/**
 * What the supervisor does when the agent's run ends, and when work runs long: pure decisions, tested without pi
 * (docs/supervision.md). The extension (extensions/supervise.ts) gathers the state and carries them out.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { EventType } from "./events.ts";
import { type WorkItem, activeItem, itemText, nextOpen } from "./workqueue.ts";

export interface EndState {
  /** The agent called loom_ask_user in this run. */
  askedUser: boolean;
  /** A question from an earlier run that the user has not answered yet. */
  questionOpen?: boolean;
  stopReason?: string;
  errorMessage?: string;
  /** The text of the agent's last message. */
  lastText: string;
  /** Messages already queued for the agent (a trial result, a follow-up). */
  pending: boolean;
  /** Trials queued or running. */
  inFlight: number;
  /** The agent's own background jobs still running (not the harness's runners): their end wakes it. */
  jobsRunning?: string[];
  queue: WorkItem[];
  /** Changes whenever the agent makes progress (ledger rows, queue changes, trials). */
  progressMark: string;
  /** The mark at the previous auto-continue, if the last end was one. */
  lastMark?: string;
  idleContinues: number;
  autoContinue: boolean;
  maxIdleContinues: number;
  /** queue-empty was already raised for this queue version. */
  emptyAnnounced: boolean;
  /** supervise.keepFed, trials waiting in the queue (not yet running), and the progress mark at the last keep-fed nudge. */
  keepFed?: boolean;
  queuedTrials?: number;
  /** The trials measuring now (their labels), for the keep-fed message. */
  inFlightTrials?: string[];
  fedMark?: string;
  /** supervise.keepFedMachines: the machines that run trials; fed means as many trials queued or running. */
  machines?: number;
  /** supervise.profileFirst: why the worker should profile before its next change (no loom_profile since the last keep, or in 3 trials). */
  profileHint?: string;
  /**
   * supervise.retryTransient and its escalation (transientLadder): the earlier stops of this episode (ms; consecutive
   * transient stops, each within 15 min of the one before), whether escalating gave up, and the rungs that are on.
   */
  retryTransient?: boolean;
  transientStops?: number[];
  transientGaveUp?: boolean;
  transientCompact?: boolean;
  transientNewSession?: boolean;
  nowMs?: number;
}

/** The retry after a transient provider error (supervise.retryTransient). */
export const TRANSIENT_RETRY = "transient-retry";
/** Rung 1: continue. */
export const TRANSIENT_MESSAGE_1 = "A transient provider error stopped your last turn; continue from your last completed step and do not restart in-flight trials.";
/** Rung 2: continue, and keep the turn small (a large re-printed output is what often trips a content filter). */
export const TRANSIENT_MESSAGE =
  "A transient provider error stopped your last turn; continue from your last completed step, do not restart in-flight trials, and do not re-print large outputs.";
/** After rung 3 (a harness compaction to a fresh context) or 4 (a new session): what the worker is told. */
export const TRANSIENT_RESUME =
  "Repeated provider errors (for example a content filter) stopped your last turns, so the harness gave you a fresh context from the ledger summary and your handoff note. Re-orient with loom_status and loom_queue list, then continue from your last completed step: do not restart in-flight trials, and do not re-print large outputs.";
export const TRANSIENT_ORIENT =
  "A new session after repeated provider errors (for example a content filter) that a compaction did not cure. Orient first: call loom_status and loom_queue list, re-read AGENTS.md and your last handoff note (the ledger has it), then continue the item in progress from its last completed step. Do not restart in-flight trials; their results will arrive.";
export const TRANSIENT_WINDOW_MS = 15 * 60_000;

/**
 * The ladder's state on disk: a new session starts a new runtime (fresh extension state), and the episode must survive
 * it so the ladder does not start over. stops: this episode's stops (ms); gaveUp: the last rung was taken.
 */
const transientFile = (stateDir: string) => path.join(stateDir, "transient.json");
/** retryAtMs: with supervise.transientBackoff, when the provider may be tried again (the next rung is due). */
export interface TransientState {
  stops: number[];
  gaveUp: boolean;
  retryAtMs?: number;
}
export function readTransient(stateDir: string, now = Date.now(), windowMs = TRANSIENT_WINDOW_MS): TransientState {
  try {
    const t = JSON.parse(fs.readFileSync(transientFile(stateDir), "utf-8"));
    const stops: number[] = Array.isArray(t.stops) ? t.stops : [];
    // An episode is consecutive stops each within the window of the one before: a long quiet gap starts a new one.
    if (stops.length && now - stops[stops.length - 1] > windowMs) return { stops: [], gaveUp: false };
    return { stops, gaveUp: !!t.gaveUp, ...(typeof t.retryAtMs === "number" ? { retryAtMs: t.retryAtMs } : {}) };
  } catch {
    return { stops: [], gaveUp: false };
  }
}

/**
 * supervise.transientBackoff: the wait before rung n of a transient-error episode. The first is about firstMin, each
 * next one 25% longer, jittered +-15%, always within [minMin, maxMin]. Re-prompting a provider that is timing out at
 * once makes a chain: qwen35 at 18:21-18:26 on 2026-11-26 went retry, retry, compact, new session, retry in 4.5 min on
 * "Request timed out".
 */
export interface TransientBackoff {
  enabled: boolean;
  firstMin: number;
  minMin: number;
  maxMin: number;
}
export function backoffMs(n: number, o: TransientBackoff, rand: () => number = Math.random): number {
  const base = o.firstMin * 1.25 ** Math.max(0, n - 1);
  const jittered = base * (1 + (rand() * 2 - 1) * 0.15);
  return Math.round(Math.min(o.maxMin, Math.max(o.minMin, jittered)) * 60_000);
}
/** The episode window: with a backoff, the next stop comes a whole wait (and the failing request) after the last. */
export function transientWindowMs(o: TransientBackoff | undefined): number {
  return TRANSIENT_WINDOW_MS + (o?.enabled ? o.maxMin * 60_000 : 0);
}
/** While backing off (the provider is erroring), when the next harness nudge may go: undefined when it may go now. */
export function backingOffUntil(stateDir: string, o: TransientBackoff | undefined, now = Date.now()): number | undefined {
  if (!o?.enabled) return undefined;
  const t = readTransient(stateDir, now, transientWindowMs(o));
  return t.retryAtMs !== undefined && t.retryAtMs > now ? t.retryAtMs : undefined;
}
export function writeTransient(stateDir: string, t: TransientState | undefined): void {
  if (!t) return void fs.rmSync(transientFile(stateDir), { force: true });
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(transientFile(stateDir), JSON.stringify(t));
}

/**
 * The ladder's compaction must not summarise with the model (the content that trips the filter would go into the
 * summary request): this one-shot flag makes the compaction extension use its ledger summary and the handoff note
 * even without a fresh handoff.
 */
const forceFile = (stateDir: string) => path.join(stateDir, "force-harness-summary");
export function requestHarnessSummary(stateDir: string): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(forceFile(stateDir), new Date().toISOString());
}
export function takeHarnessSummaryRequest(stateDir: string): boolean {
  try {
    fs.rmSync(forceFile(stateDir));
    return true;
  } catch {
    return false;
  }
}

/** The ladder's next rung for an episode: the stops so far (this one included), and which rungs are on. */
export function transientRung(n: number, o: { compact?: boolean; newSession?: boolean; gaveUp?: boolean }): "retry" | "retry-quiet" | "compact" | "new-session" | "stalled" | "quiet" {
  if (o.gaveUp) return "quiet";
  const rungs = ["retry", "retry-quiet", ...(o.compact !== false ? ["compact" as const] : []), ...(o.newSession !== false ? ["new-session" as const] : [])] as const;
  return n <= rungs.length ? rungs[n - 1] : "stalled";
}

/**
 * A provider failure that a retry can get past: a content filter on a harmless turn, a 5xx, a gateway or upstream
 * timeout, an overloaded model. Quota and authentication errors are not: they need a person.
 */
export function isTransientError(msg: string | undefined): boolean {
  const m = msg ?? "";
  if (/quota|insufficient|billing|unauthori[sz]ed|forbidden|invalid api key|\b40[13]\b/i.test(m)) return false;
  return /content[_ ]filter|\b5\d\d\b|internal server error|bad gateway|service unavailable|gateway time-?out|upstream|timed? ?out|timeout|overloaded|ECONNRESET|socket hang up|fetch failed|terminated/i.test(m);
}

/** The keep-fed nudge (supervise.keepFed): one trial or none measuring, nothing queued behind it. */
export const KEEP_FED = "keep-fed";
const feedMessage = (inFlight: number, trials: string[] = []) =>
  inFlight
    ? `Keep the GPU fed: prepare and submit the next candidate GPU-free while ${trials.length ? trials.join(", ") : "the running trial"} measures (loom_try queues it behind; editing and reading do not touch the GPU). If no candidate is worth measuring yet, say so in one line and why.`
    : "Keep the GPU fed: no trial is measuring or queued; prepare the next candidate and submit it with loom_try now. If no candidate is worth measuring yet, say so in one line and why.";

export type EndAction =
  | { kind: "none"; why: string }
  | { kind: "continue"; message: string; item: string }
  | { kind: "event"; type: EventType; text: string }
  /** The transient-error ladder's heavier rungs, carried out by the extension (a compaction, a new session). */
  | { kind: "escalate"; step: "compact" | "new-session"; text: string };

/** The run ended asking the user something: its last lines hold a question, or it says it is blocked. */
export function endsWithQuestion(text: string): boolean {
  const lines = text.trim().split("\n").map((l) => l.trim()).filter(Boolean).slice(-3);
  return lines.some((l) => /\?\s*(\**|`*)\s*$/.test(l)) || /\bBLOCKED\b/.test(lines.join(" "));
}

const tail = (t: string, n = 600) => {
  const s = t.trim();
  return s.length > n ? `...${s.slice(-n)}` : s;
};

export function decideEnd(s: EndState): EndAction {
  if (s.pending) return { kind: "none", why: "a message is already on its way" };
  if (s.stopReason === "aborted") return { kind: "none", why: "interrupted by the user" };
  if (s.stopReason === "error") {
    // A transient provider error: the escalation ladder (retry, retry small, compact to a fresh context, new session and
    // stalled), one rung per consecutive stop; quiet once it gave up, until a run ends normally.
    if (s.retryTransient && isTransientError(s.errorMessage)) {
      const n = (s.transientStops ?? []).length + 1;
      const last = (s.errorMessage ?? "").slice(0, 200);
      const rung = transientRung(n, { compact: s.transientCompact, newSession: s.transientNewSession, gaveUp: s.transientGaveUp });
      if (rung === "retry") return { kind: "continue", message: TRANSIENT_MESSAGE_1, item: TRANSIENT_RETRY };
      if (rung === "retry-quiet") return { kind: "continue", message: TRANSIENT_MESSAGE, item: TRANSIENT_RETRY };
      if (rung === "compact") return { kind: "escalate", step: "compact", text: `${n} transient provider errors in a row (last: ${last}): compacting to a fresh context and resuming` };
      if (rung === "new-session") return { kind: "escalate", step: "new-session", text: `${n} transient provider errors in a row, a compaction did not cure them (last: ${last}): starting a new session; not escalating further` };
      if (rung === "quiet") return { kind: "none", why: "transient provider errors: escalation already gave up (stalled raised)" };
      return { kind: "event", type: "stalled", text: `${n} transient provider errors in a row (last: ${last}); not retrying again until a run ends normally` };
    }
    return { kind: "event", type: "stopped", text: `the run ended with an error: ${(s.errorMessage ?? "").slice(0, 300)}` };
  }
  if (s.askedUser) return { kind: "none", why: "the agent asked the user (event already raised)" };
  if (endsWithQuestion(s.lastText)) return { kind: "event", type: "question", text: tail(s.lastText) };
  if (s.questionOpen) return { kind: "none", why: "waiting for the user's answer to an open question" };
  // Keep the GPU fed, once per progress state (a nudge that changed nothing is not repeated: the stall guard).
  // One measuring and none queued behind it (any workspace), or fewer in flight than machines run trials (keepFedMachines).
  const hungry = (s.inFlight < 2 && !s.queuedTrials) || (!!s.machines && s.inFlight < s.machines);
  const feed = !!s.keepFed && hungry && s.fedMark !== s.progressMark;
  const withProfile = (m: string) => (s.profileHint ? `Profile first (${s.profileHint}): loom_profile shows where the time goes now, with a verdict per hot kernel. ${m}` : m);
  const fed: EndAction = { kind: "continue", message: withProfile(feedMessage(s.inFlight, s.inFlightTrials)), item: KEEP_FED };
  if (s.inFlight > 0) return feed ? fed : { kind: "none", why: "waiting for a trial result" };
  if (s.jobsRunning?.length) return { kind: "none", why: `waiting for job ${s.jobsRunning.join(", ")} (its end wakes the agent)` };
  const active = activeItem(s.queue);
  const next = nextOpen(s.queue);
  const it = active ?? next;
  if (it) {
    if (!s.autoContinue) return { kind: "event", type: "idle", text: `stopped with ${it.id} (${it.title}) ${active ? "in progress" : "open"}: ${tail(s.lastText, 300)}` };
    const stuck = s.lastMark !== undefined && s.lastMark === s.progressMark;
    if (stuck && s.idleContinues >= s.maxIdleContinues) {
      return { kind: "event", type: "stalled", text: `stopped ${s.idleContinues + 1} times in a row without progress on ${it.id} (${it.title}); not continuing it again. Last words: ${tail(s.lastText, 300)}` };
    }
    const message = active
      ? `Continue toward goal ${active.id} (${active.title}), choosing your own next step from your diagnosis. When the goal is met, or you have a measured reason to stop, call loom_queue done or stop with a one-line result (commit, numbers); then take the next goal. If you need a decision from the user, call loom_ask_user.`
      : `Start the next queue item: ${next!.id} ${next!.title}${itemText(next!) ? `\n${itemText(next!)}` : ""}\nCall loom_queue start first. If you need a decision from the user, call loom_ask_user.`;
    return { kind: "continue", message: withProfile(message), item: it.id };
  }
  if (feed) return fed;
  if (s.queue.length) return s.emptyAnnounced ? { kind: "none", why: "queue-empty already raised" } : { kind: "event", type: "queue-empty", text: `all ${s.queue.length} queue items are finished. Last words: ${tail(s.lastText, 300)}` };
  return { kind: "event", type: "idle", text: tail(s.lastText) };
}

/* ------------------------------------------------------------------------------------------ */
/* reload on request                                                                           */

/**
 * `loom-pi reload` asks the running session to reload the harness (new code, new config). pi reloads only from a
 * command, and not while the agent runs, so the request waits for the end of a run (or an idle moment); the message
 * that would have continued the agent is kept and sent by the reloaded runtime.
 */
const reqFile = (stateDir: string) => path.join(stateDir, "reload-request.json");
const resumeFile = (stateDir: string) => path.join(stateDir, "reload-resume.json");

export function requestReload(stateDir: string, now = new Date(), opts: { now?: boolean } = {}): void {
  fs.mkdirSync(stateDir, { recursive: true });
  // A later request keeps the earliest time (reloads batch) but can make it immediate.
  let ts = now.toISOString();
  let immediate = !!opts.now;
  try {
    const prev = JSON.parse(fs.readFileSync(reqFile(stateDir), "utf-8"));
    if (prev.ts && prev.ts < ts) ts = prev.ts;
    immediate ||= !!prev.now;
  } catch {
    // none pending
  }
  fs.writeFileSync(reqFile(stateDir), JSON.stringify({ ts, now: immediate }));
}

/**
 * A reload changes the system prompt and tools, so the next request misses the prompt cache: do it when the cache is
 * cold anyway (idle at least the cache TTL, or a compaction just rebuilt it), or when it was asked for now, or once it
 * has waited maxDelayMin. Several requests in between become one reload.
 */
export function reloadDue(stateDir: string, s: { idleSinceMs?: number; compactedAtMs?: number; nowMs: number; cacheTtlMin: number; maxDelayMin: number }): string | undefined {
  let req: { ts?: string; now?: boolean };
  try {
    req = JSON.parse(fs.readFileSync(reqFile(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
  if (req.now) return "asked for now";
  if (s.idleSinceMs !== undefined && s.nowMs - s.idleSinceMs >= s.cacheTtlMin * 60_000) return "idle past the cache TTL";
  if (s.compactedAtMs !== undefined && s.nowMs - s.compactedAtMs < 2 * 60_000) return "right after a compaction";
  if (req.ts && s.nowMs - Date.parse(req.ts) >= s.maxDelayMin * 60_000) return `waited ${s.maxDelayMin} min`;
  return undefined;
}

/** Take a pending reload request, recording what to send once reloaded. False when there is none. */
export function takeReload(stateDir: string, resume: string | undefined): boolean {
  try {
    fs.rmSync(reqFile(stateDir));
  } catch {
    return false;
  }
  fs.writeFileSync(resumeFile(stateDir), JSON.stringify({ message: resume ?? null }));
  return true;
}

export const reloadPending = (stateDir: string) => fs.existsSync(reqFile(stateDir));

/** The pending reload request: when it was first asked for, and whether now. */
export function reloadRequest(stateDir: string): { ts?: string; now?: boolean } | undefined {
  try {
    return JSON.parse(fs.readFileSync(reqFile(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
}

/** After a reload: the message to resume with (null: none), or undefined when this start was not ours. */
export function takeResume(stateDir: string): string | null | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(resumeFile(stateDir), "utf-8"));
    fs.rmSync(resumeFile(stateDir));
    return r.message ?? null;
  } catch {
    return undefined;
  }
}

/* ------------------------------------------------------------------------------------------ */
/* watchdog                                                                                    */

export interface Running {
  key: string;
  what: string;
  startedMs: number;
}

/**
 * Work far past its usual time: a tool call past `longToolMin`, or a trial past `stallFactor` times the typical
 * trial (and at least 15 minutes past it). Each key is reported once.
 */
export function overdue(now: number, tools: Running[], trials: Running[], opts: { longToolMin: number; stallFactor: number; typicalTrialMin?: number }, reported: Set<string>): Array<{ type: EventType; key: string; text: string }> {
  const out: Array<{ type: EventType; key: string; text: string }> = [];
  for (const t of tools) {
    const min = (now - t.startedMs) / 60_000;
    if (min >= opts.longToolMin && !reported.has(t.key)) out.push({ type: "long-tool", key: t.key, text: `${t.what} has been running for ${Math.round(min)} min` });
  }
  if (opts.typicalTrialMin !== undefined) {
    const limit = Math.max(opts.typicalTrialMin * opts.stallFactor, opts.typicalTrialMin + 15);
    for (const t of trials) {
      const min = (now - t.startedMs) / 60_000;
      if (min >= limit && !reported.has(t.key)) out.push({ type: "stalled", key: t.key, text: `${t.what} has been running for ${Math.round(min)} min; trials usually take ${Math.round(opts.typicalTrialMin)} min` });
    }
  }
  return out;
}

/** A running trial as the supervisor sees it: its stage and last progress update, if the runner reported them. */
export interface TrialRun extends Running {
  stage?: string;
  progressAt?: number;
  long?: boolean;
}

export interface TrialExpectations {
  /** p75 minutes up to the end of perf; and of whole trials that ran guards (long-context ones apart). */
  perf: number;
  full: number;
  perfLong: number;
  fullLong: number;
}

const LATE_STAGES = new Set(["guards", "gate", "scenarios", "profile", "audit", "publishable", "champion-check"]);
const p75 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.75))];

/**
 * How long a trial like this one usually takes, from the recent ledger (p75): up to the end of perf while it is still
 * there, a whole guarded trial once it reached the guards; long-context trials (focus long, or a -long lever) apart.
 * One median for every trial (8-12 min) made every trial that reached its 35-min guards a false stall.
 */
export function trialExpectations(rows: Array<{ stages?: Array<{ name: string; seconds: number }>; focus?: string; lever?: string; label?: string }>, recent = 60): TrialExpectations {
  const r = rows.filter((x) => x.stages?.length).slice(-recent);
  const isLong = (x: (typeof r)[number]) => x.focus === "long" || /(^|-)long(-|$)/.test(x.lever ?? "");
  const perfEnd = (x: (typeof r)[number]) => {
    const i = x.stages!.findIndex((s) => s.name === "perf");
    return i < 0 ? undefined : x.stages!.slice(0, i + 1).reduce((a, s) => a + s.seconds, 0) / 60;
  };
  const whole = (x: (typeof r)[number]) => (x.stages!.some((s) => s.name === "guards") ? x.stages!.reduce((a, s) => a + s.seconds, 0) / 60 : undefined);
  const pick = (f: (x: (typeof r)[number]) => number | undefined, long: boolean | undefined, dflt: number) => {
    const xs = r.filter((x) => long === undefined || isLong(x) === long).map(f).filter((v): v is number => v !== undefined);
    return xs.length >= 3 ? p75(xs) : undefined;
  };
  const perf = pick(perfEnd, false, 0) ?? pick(perfEnd, undefined, 0) ?? 20;
  const full = pick(whole, false, 0) ?? pick(whole, undefined, 0) ?? 60;
  return { perf, full, perfLong: pick(perfEnd, true, 0) ?? perf, fullLong: pick(whole, true, 0) ?? full };
}

/**
 * Stalled trials: running past stallFactor x what a trial like this one takes at its stage, or with no progress update
 * for stallNoProgressMin, or past stallCeilingMin. While a trial waits for the GPU only the ceiling applies.
 */
export function trialStalls(now: number, trials: TrialRun[], exp: TrialExpectations, opts: { stallFactor: number; stallNoProgressMin: number; stallCeilingMin: number }, reported: Set<string>): Array<{ type: EventType; key: string; text: string }> {
  const out: Array<{ type: EventType; key: string; text: string }> = [];
  for (const t of trials) {
    if (reported.has(t.key)) continue;
    const min = (now - t.startedMs) / 60_000;
    const late = !!t.stage && LATE_STAGES.has(t.stage);
    const expected = late ? (t.long ? exp.fullLong : exp.full) : t.stage === undefined ? (t.long ? exp.fullLong : exp.full) : t.long ? exp.perfLong : exp.perf;
    const like = `trials like it${t.long ? " (long context)" : ""} ${late || t.stage === undefined ? "with guards" : "up to perf"} usually take up to ${Math.round(expected)} min`;
    const idle = t.progressAt !== undefined && t.stage !== "waiting for the GPU" ? (now - t.progressAt) / 60_000 : 0;
    let why: string | undefined;
    if (min >= opts.stallCeilingMin) why = `has been running for ${Math.round(min)} min, past the ${opts.stallCeilingMin}-min ceiling`;
    else if (idle >= opts.stallNoProgressMin) why = `has made no progress for ${Math.round(idle)} min (stage ${t.stage})`;
    // Queued behind other GPU work is not a stall (the holder is watched on its own); only the ceiling applies then.
    else if (t.stage !== "waiting for the GPU" && min >= expected * opts.stallFactor) why = `has been running for ${Math.round(min)} min${t.stage ? ` (now ${t.stage})` : ""}; ${like}`;
    if (why) out.push({ type: "stalled", key: t.key, text: `${t.what} ${why}` });
  }
  return out;
}
