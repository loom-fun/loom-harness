/**
 * Smart compaction: when to compact, and what to keep.
 *
 * The manual routine this replaces: stop the agent, ask it to write its
 * discoveries to a file, compact, and hope the summary kept the right things.
 * After every one of the five compactions in the Inkling-2 session, 71% of the
 * model's first file-touching calls were on files it had already read.
 *
 * Policy (pure, tested): compact early, at a safe boundary, after the model has
 * written down what it learned. A *checkpoint* turn asks it to record findings
 * and a handoff note into the ledger; then the summary is built from the ledger,
 * the user's own words and the harness state, not re-derived by a summarizer
 * that never saw which facts were hard-won. If no handoff exists, pi's default
 * summary runs and the same state is injected afterwards.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { capVerdict, formatEnvDiff, type Ledger, type LedgerEntry, type NoteKind, type Outcome } from "./ledger.ts";

export interface Policy {
  enabled: boolean;
  /** Compact at the next safe boundary once context reaches this. */
  softTokens: number;
  /** Compact at the next turn end, boundary or not, once context reaches this. */
  hardTokens: number;
  /** Never compact again sooner than this many turns after the last one. */
  minTurnsBetween: number;
  /** Kept for old configs; no longer used: there is no compaction on a turn timeout (compaction_integrity_20261125). */
  checkpointTimeoutTurns: number;
  /** Without a handoff this many turns after the checkpoint request, the checkpoint is sent once more. */
  checkpointResendTurns: number;
  /**
   * The only compaction without a finished handoff: at this context (below pi's own auto-compaction, contextWindow -
   * reserveTokens), with the harness's ledger summary, logged as an incident. 0: none.
   */
  emergencyTokens: number;
}

export const DEFAULT_POLICY: Policy = {
  enabled: true,
  softTokens: 200_000,
  hardTokens: 350_000,
  minTurnsBetween: 25,
  checkpointTimeoutTurns: 3,
  checkpointResendTurns: 6,
  emergencyTokens: 0,
};

const EDIT_TOOLS = new Set(["edit", "write", "clone_block", "replace_range"]);
const BOUNDARY_TOOLS = new Set(["loom_try", "loom_submit", "loom_note", "loom_finish", "loom_status", "loom_revert"]);

export interface PolicyState {
  ctxTokens: number;
  turn: number;
  lastCompactionTurn: number;
  /** Tool names called in each recent turn, oldest first. */
  recentTools: string[][];
  checkpointRequestedAtTurn?: number;
  /** A handoff note exists that is newer than the last compaction and the checkpoint request. */
  handoffFresh: boolean;
  /** A trial or job the agent is waiting on is in flight. */
  busy: boolean;
  /** The checkpoint was already sent a second time. */
  checkpointResent?: boolean;
  /** A message is on its way to the agent (a trial result about to land): no checkpoint before it. */
  pending?: boolean;
}

export type Decision = { action: "none" } | { action: "checkpoint"; why: string; resend?: boolean } | { action: "compact"; why: string; emergency?: boolean };

/** A safe moment: the last turn concluded something, or the last two turns edited nothing. */
export function isBoundary(s: PolicyState): boolean {
  if (s.busy) return false;
  const last = s.recentTools.at(-1) ?? [];
  if (last.some((t) => BOUNDARY_TOOLS.has(t))) return true;
  const lastTwo = s.recentTools.slice(-2).flat();
  return !lastTwo.some((t) => EDIT_TOOLS.has(t));
}

/**
 * Compact only after a finished handoff (the user's rule, 2026-11-25): the checkpoint asks for findings, levers and one
 * handoff note; that handoff, written after the request, is the signal. No compaction on a turn timeout: the checkpoint
 * is sent once more after checkpointResendTurns. The one exception is emergencyTokens, just under pi's own
 * auto-compaction, with the harness's ledger summary.
 */
export function decide(p: Policy, s: PolicyState): Decision {
  if (!p.enabled) return { action: "none" };
  if (p.emergencyTokens > 0 && s.ctxTokens >= p.emergencyTokens) {
    return { action: "compact", emergency: true, why: `emergency: context ${Math.round(s.ctxTokens / 1000)}k >= ${Math.round(p.emergencyTokens / 1000)}k${s.handoffFresh ? "" : " without a finished handoff"}` };
  }
  if (s.turn - s.lastCompactionTurn < p.minTurnsBetween) return { action: "none" };
  const level = s.ctxTokens >= p.hardTokens ? "hard" : s.ctxTokens >= p.softTokens ? "soft" : undefined;
  if (!level) return { action: "none" };
  if (level === "soft" && !isBoundary(s)) return { action: "none" };
  const why = `${level}: context ${Math.round(s.ctxTokens / 1000)}k >= ${Math.round((level === "hard" ? p.hardTokens : p.softTokens) / 1000)}k`;
  if (s.handoffFresh) return { action: "compact", why: `${why}; handoff written` };
  if (s.pending) return { action: "none" };
  if (s.checkpointRequestedAtTurn === undefined) return { action: "checkpoint", why };
  if (!s.checkpointResent && s.turn - s.checkpointRequestedAtTurn >= p.checkpointResendTurns) return { action: "checkpoint", resend: true, why: `${why}; no handoff ${p.checkpointResendTurns} turns after the checkpoint: asking once more` };
  return { action: "none" };
}

/**
 * Compact before a long wait. Most uncached input in the Inkling sessions (41-45%) came from requests after an idle
 * gap longer than the prompt cache lives (5 minutes): the agent waited on a trial with 300k+ of context, then the
 * result re-sent all of it uncached. Compacting while idle, with the cache still warm, makes that re-send small.
 * Only for a wait expected to outlast the cache, with a context large enough to be worth it, and never with a message
 * already on its way.
 */
export interface WaitState {
  ctxTokens: number;
  turn: number;
  lastCompactionTurn: number;
  /** Trials running or queued. */
  inFlight: number;
  /** Expected minutes until the next result, if known. */
  remainingMin?: number;
  /** A message is already queued for the agent (a result arriving). */
  pending: boolean;
  checkpointRequestedAtTurn?: number;
  handoffFresh: boolean;
}

export function decideIdle(p: Policy & { beforeWaitTokens: number; cacheTtlMin: number }, s: WaitState): Decision {
  if (!p.enabled || !p.beforeWaitTokens || s.pending || !s.inFlight) return { action: "none" };
  if (s.remainingMin === undefined || s.remainingMin < p.cacheTtlMin || s.ctxTokens < p.beforeWaitTokens) return { action: "none" };
  if (s.turn - s.lastCompactionTurn < p.minTurnsBetween) return { action: "none" };
  const why = `idle about ${Math.round(s.remainingMin)} min for a result, with ${Math.round(s.ctxTokens / 1000)}k context: compact while the cache is warm`;
  if (s.handoffFresh) return { action: "compact", why: `${why}; handoff written` };
  if (s.checkpointRequestedAtTurn === undefined) return { action: "checkpoint", why };
  // No handoff, no compaction: the agent finishes it when it wakes (it is still owed).
  return { action: "none" };
}

/** What the agent is told after the harness compacted in the middle of its run (which aborts that run). */
export const RESUME_MESSAGE = (what: string) =>
  `${what}. Your run was interrupted by it, not by the user. Continue where you left off: re-read the summary (handoff, queue item in progress), then carry on, and keep the GPUs fed (prepare and submit the next candidate while trials measure).`;

/** After a compaction while idle (before a wait): the agent resumes too (Neon-Qwen sat idle after one, 2026-11-26). */
export const IDLE_RESUME_MESSAGE =
  "Compaction is done. Continue from your handoff: prepare and submit the next candidate, and keep the GPUs fed (a trial measuring does not stop you preparing the next one; loom_try queues it behind). If you are truly blocked, say why in one line.";

/** The reason after a "BLOCKED:" line in a handoff: the agent says nothing can be prepared or submitted now. */
export function handoffBlocked(text: string | undefined): string | undefined {
  const m = /^\s*\**BLOCKED\**:\s*(.+)$/m.exec(text ?? "");
  return m ? m[1].trim().slice(0, 300) : undefined;
}

/**
 * What follows a harness compaction: a resume (mid-run: the run was aborted; idle: compaction.resumeIdle), unless the
 * latest handoff says the agent is truly blocked ("BLOCKED: reason"), which is reported instead of resumed.
 */
export function afterCompaction(o: { midRun: boolean; resumeIdle: boolean; handoff?: string; what: string; closedDoors?: string[]; queueItem?: string }): { message?: string; blocked?: string } {
  const blocked = handoffBlocked(o.handoff);
  if (blocked) return { blocked };
  const suffix = o.closedDoors?.length
    ? `\n\nClosed doors${o.queueItem ? ` for ${o.queueItem}` : ""} (from prior trials; do not re-try without a new mechanism):\n${o.closedDoors.map((l) => `- ${l}`).join("\n")}`
    : "";
  if (o.midRun) return { message: `${RESUME_MESSAGE(o.what)}${suffix}` };
  if (o.resumeIdle) return { message: `${o.what === "Compaction is done" ? IDLE_RESUME_MESSAGE : `${o.what}. ${IDLE_RESUME_MESSAGE.replace(/^Compaction is done\. /, "")}`}${suffix}` };
  return {};
}

/** A compaction the harness started, so the abort it causes is not read as the agent or the user stopping. */
export function markCompacting(stateDir: string, midRun: boolean, now = Date.now()): void {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "compacting.json"), JSON.stringify({ since: now, midRun }));
}

export function clearCompacting(stateDir: string): void {
  fs.rmSync(path.join(stateDir, "compacting.json"), { force: true });
}

/** A compaction the harness started in the last `maxMin` minutes and that has not finished. */
export function harnessCompacting(stateDir: string, now = Date.now(), maxMin = 15): boolean {
  try {
    const m = JSON.parse(fs.readFileSync(path.join(stateDir, "compacting.json"), "utf-8"));
    return now - Number(m.since) < maxMin * 60_000;
  } catch {
    return false;
  }
}

/** How every harness compaction summary starts: what the session must find stored after a compaction. */
export const SUMMARY_HEADER = "# Session state";

/** The checkpoint once more, when no handoff followed it (lib/compaction.ts decide: checkpointResendTurns). */
export const CHECKPOINT_RESEND = "Reminder: the context checkpoint is still open, and nothing is compacted until you finish it. Record what is not yet recorded (findings, gotchas, decisions, lever conclusions), then write exactly one loom_note of kind handoff. Take the time you need.";

export const CHECKPOINT_MESSAGE = `Context checkpoint. I am about to compact this conversation to keep it fast and cheap, and anything you have not written down will be lost. Do not start new work. Now:
1. For every finding that took effort to discover, every gotcha, and every decision with its reason that is not yet recorded, call loom_note (kind finding, gotcha or decision; under 600 characters each; include the evidence or file:line).
2. For every lever you have learned something about, call loom_note with kind lever, the lever name, an outcome (kept, rejected or inconclusive) and the measured reason.
3. Finish with exactly one loom_note of kind handoff: the goal, what you were in the middle of, the exact next three steps, and anything uncommitted or half-edited.
You are resumed right after the compaction. Only if you are truly blocked (nothing you can prepare or submit until something outside you changes), start the handoff with a line "BLOCKED: <reason>".`;

/* ------------------------------------------------------------------------------------------ */
/* notes                                                                                       */

export interface NoteParams {
  kind: NoteKind | "lever";
  text?: string;
  lever?: string;
  outcome?: Outcome;
  evidence?: string;
  supersedes?: string;
  /** For an idea: the kernel or family it targets; for a ceiling: the kernel or family measured. */
  target?: string;
  /** For a ceiling: the measured percent of the hardware ceiling (bandwidth or compute) the target reaches. */
  ceilingPct?: number;
  /** For an idea: the end-to-end gain expected, percent on a metric (ranks it when it has no single hot spot). */
  expectedGainPct?: number;
  metric?: string;
  /** The artifact backing a quality claim, hashed (lib/evidence.ts). */
  artifact?: { path: string; sha256: string; bytes: number };
  /** Lever and idea notes (lib/levernotes.ts): family keys, source class, %-of-roof, new-mechanism paragraph, stage, gain. */
  family?: string[];
  sourceClass?: string;
  roofPct?: number;
  mechanism?: string;
  stage?: string;
  gainPct?: number;
}

/** The lever-note fields a row keeps, when set. */
const leverFields = (p: NoteParams) =>
  Object.fromEntries(Object.entries({ family: p.family, sourceClass: p.sourceClass, roofPct: p.roofPct, mechanism: p.mechanism, stage: p.stage, gainPct: p.gainPct }).filter(([, v]) => v !== undefined));

const MAX_NOTE = 1200;
const MAX_HANDOFF = 3000;

/** Validate and record a note or lever conclusion. Throws with a message the model can act on. */
export function recordNote(ledger: Ledger, p: NoteParams): LedgerEntry {
  const text = (p.text ?? "").trim();
  if (p.kind === "lever") {
    if (!p.lever) throw new Error("kind lever needs `lever` (the lever's name)");
    const outcome = p.outcome ?? "open";
    if ((outcome === "kept" || outcome === "rejected") && text.length < 10) {
      throw new Error(`a ${outcome} lever needs a measured reason in \`text\` (what number or failure decided it)`);
    }
    return ledger.append({ kind: "lever", lever: p.lever, outcome, reason: text || undefined, evidence: p.evidence, ...(p.artifact ? { artifact: p.artifact } : {}), ...leverFields(p) });
  }
  if (!text) throw new Error("`text` is required");
  if (p.kind === "ceiling" && (!p.target || !(typeof p.ceilingPct === "number" && p.ceilingPct > 0 && p.ceilingPct <= 150) || !p.evidence)) {
    throw new Error("kind ceiling needs `target` (the kernel or family), `ceilingPct` (measured percent of its bandwidth or compute ceiling) and `evidence` (the microbenchmark or roofline numbers)");
  }
  const max = p.kind === "handoff" ? MAX_HANDOFF : MAX_NOTE;
  if (text.length > max) throw new Error(`${p.kind} notes are limited to ${max} characters (got ${text.length}); say it shorter`);
  return ledger.append({ kind: "note", noteKind: p.kind, text, evidence: p.evidence, supersedes: p.supersedes, lever: p.lever, ...(p.target ? { target: p.target } : {}), ...(p.kind === "ceiling" ? { ceilingPct: p.ceilingPct } : {}), ...(p.expectedGainPct !== undefined ? { expectedGain: { metric: p.metric ?? "dec_tps", pct: p.expectedGainPct } } : {}), ...(p.artifact ? { artifact: p.artifact } : {}), ...(p.kind === "idea" ? leverFields(p) : {}) });
}

/* ------------------------------------------------------------------------------------------ */
/* summary                                                                                     */

export interface SummaryInput {
  /** The user's messages, oldest first, as typed (skill expansions are shortened here). */
  userMessages: string[];
  /** The harness rules the model must keep following. */
  rules?: string;
  /** Rules the user added during the run (loom-pi tell --rule). */
  standingRules?: string[];
  /** The work queue, formatted (lib/workqueue.ts). */
  queue?: string[];
  ledger: Ledger;
  champion?: { label: string; metrics: Record<string, number>; env?: Record<string, string> };
  targets?: Record<string, number>;
  budget?: { leftMin?: number; totalMin?: number };
  /** Files changed in the working tree since the champion. */
  dirtyFiles?: string[];
  jobs?: string[];
  readFiles?: string[];
  modifiedFiles?: string[];
  includeHandoff?: boolean;
  /** Compact closed-door records for the active queue item's families (lib/closeddoors.ts). */
  closedDoors?: string[];
  maxChars?: number;
  /** Only handoffs and findings newer than this ISO time count as "since the last compaction" in the header. */
  sinceIso?: string;
  /** A main's tracks (lib/tracks.ts trackSummary): each lane's branch, running jobs, last handoff and newest notes. */
  tracks?: string[][];
}

const trim = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** `<skill name="x" ...>long text</skill>` becomes `[skill x invoked]`. */
export function shortenUserMessage(text: string): string {
  const m = /^<skill name="([^"]+)"/.exec(text.trimStart());
  return m ? `[skill ${m[1]} invoked]` : text;
}

interface Section {
  title: string;
  lines: string[];
  /** Lower trims first. */
  priority: number;
  /** Lines that are never trimmed away. */
  keep: number;
}

const noteLine = (e: LedgerEntry) => `- (${e.id}) ${trim(e.text ?? "", 400)}${e.evidence ? ` [${e.evidence}]` : ""}`;

export function buildSummary(i: SummaryInput): string {
  const max = i.maxChars ?? 24_000;
  const sections: Section[] = [];

  // The user's words, verbatim: they are the directives that must survive every compaction.
  // A bare harness command (/loom-reload, sent as text by an older harness) is not something the user said.
  const msgs = i.userMessages.map(shortenUserMessage).filter((m) => m.trim() && !/^\/loom-[\w-]+\s*$/.test(m.trim()));
  const dir: string[] = [];
  msgs.forEach((m, idx) => {
    const recent = idx >= msgs.length - 3;
    dir.push(`- ${trim(m.replace(/\n{3,}/g, "\n\n"), recent ? 6000 : 1500)}`);
  });
  sections.push({ title: "Directives (the user's words, verbatim; follow them)", lines: dir, priority: 9, keep: 3 });

  if (i.standingRules?.length) sections.push({ title: "Standing rules the user added during the run (follow them)", lines: i.standingRules.map((r) => `- ${trim(r, 800)}`), priority: 10, keep: i.standingRules.length });
  if (i.queue?.length) sections.push({ title: "Work queue (the user's order; loom_queue to start, finish or stop items)", lines: i.queue, priority: 10, keep: i.queue.length });
  if (i.rules) sections.push({ title: "Harness rules", lines: [trim(i.rules, 2500)], priority: 8, keep: 1 });

  const state: string[] = [];
  if (i.champion) {
    state.push(`champion: ${i.champion.label} ` + Object.entries(i.champion.metrics).map(([k, v]) => `${k}=${Number(v).toFixed(2)}`).join(" "));
    if (i.targets) {
      state.push(
        "progress vs targets: " +
          Object.entries(i.targets)
            .map(([k, t]) => {
              const v = i.champion!.metrics[k];
              return v === undefined ? `${k} n/a` : `${k} ${((v / t) * 100).toFixed(0)}% of ${t}`;
            })
            .join(", "),
      );
    }
  } else state.push("champion: none yet (the first loom_try measures the current tree as the baseline)");
  if (i.budget?.leftMin !== undefined) state.push(`budget left: ${Math.round(i.budget.leftMin)} min${i.budget.totalMin ? ` of ${Math.round(i.budget.totalMin)}` : ""}`);
  if (i.dirtyFiles?.length) state.push(`uncommitted changes since the champion: ${i.dirtyFiles.slice(0, 15).join(", ")}${i.dirtyFiles.length > 15 ? ` (+${i.dirtyFiles.length - 15})` : ""}`);
  if (i.jobs?.length) state.push(`running jobs: ${i.jobs.join("; ")}`);
  sections.push({ title: "State", lines: state, priority: 10, keep: state.length });

  if (i.tracks?.length) {
    const lines = i.tracks.flat();
    sections.push({ title: "Tracks (lane workspaces this main drives; pass track to act there)", lines, priority: 10, keep: lines.length });
  }

  const levers = i.ledger.levers();
  sections.push({
    title: "Levers (newest status; a lever is finished only with a measured reason)",
    lines: levers.map((l) => `- ${l.lever}: ${l.outcome}${l.reason ? ` - ${trim(l.reason, 220)}` : ""}${l.evidence ? ` [${l.evidence}]` : ""}`),
    priority: 6,
    keep: 3,
  });

  if (i.closedDoors?.length) {
    sections.push({
      title: "Closed doors for current queue families (automatic shared log; do not re-try without a new mechanism)",
      lines: i.closedDoors.map((l) => `- ${trim(l, 240)}`),
      priority: 8,
      keep: 4,
    });
  }

  const notes = i.ledger.notes(["finding", "gotcha", "decision"]);
  sections.push({
    title: "Findings, gotchas and decisions (hard-won; do not rediscover)",
    lines: notes.map((e) => `[${e.noteKind}]${noteLine(e).slice(1)}`),
    priority: 7,
    keep: 8,
  });

  // The agent's own ideas survive compaction: they are what it was going to try.
  const ideas = i.ledger.notes(["idea"]);
  sections.push({ title: "Your own ideas (recorded with loom_note kind idea)", lines: ideas.map((e) => `- (${e.id})${e.target ? ` [${e.target}]` : ""} ${trim(e.text ?? "", 300)}`), priority: 6, keep: 4 });

  const variants = i.ledger.query({ kind: "variant", limit: 12 }).reverse();
  sections.push({
    title: "Recent experiments (newest first)",
    lines: variants.map((e) => {
      const m = Object.entries(e.metrics ?? {}).slice(0, 4).map(([k, v]) => `${k}=${Number(v).toFixed(1)}`).join(" ");
      const env = formatEnvDiff(e.env, i.champion?.env);
      const verdict = capVerdict(e.verdict, 160);
      return `- ${e.label ?? e.id}${env ? ` {${env}}` : ""} ${m}${verdict ? ` => ${verdict}` : ""}`;
    }),
    priority: 3,
    keep: 3,
  });

  const consults = i.ledger.query({ kind: "consult", limit: 6 }).reverse();
  sections.push({
    title: "Companion consultations (answers are saved; read the file, do not ask again)",
    lines: consults.map((e) => `- ${e.label}: ${trim(e.text ?? "", 120)} [${e.verdict}${e.evidence ? `; ${e.evidence}` : ""}]`),
    priority: 4,
    keep: 2,
  });

  const files: string[] = [];
  if (i.modifiedFiles?.length) files.push(`modified: ${i.modifiedFiles.slice(0, 30).join(", ")}`);
  if (i.readFiles?.length) files.push(`read: ${i.readFiles.slice(0, 30).join(", ")}`);
  sections.push({ title: "Files touched (their contents are not in context; use loom_symbol or read ranges)", lines: files, priority: 2, keep: 0 });

  if (i.includeHandoff !== false) {
    const h = i.ledger.notes(["handoff"])[0];
    if (h) sections.push({ title: `Handoff (written by the model before compaction, ${h.ts.slice(0, 16).replace("T", " ")})`, lines: [h.text ?? ""], priority: 10, keep: 1 });
  }

  const render = () =>
    sections
      .filter((s) => s.lines.length)
      .sort((a, b) => order.indexOf(a.title) - order.indexOf(b.title))
      .map((s) => `## ${s.title}\n${s.lines.join("\n")}`)
      .join("\n\n");
  const order = sections.map((s) => s.title);

  const header = `${SUMMARY_HEADER} (rebuilt by the harness; the ledger holds the rest: loom_status, loom_ledger)\n\n`;
  const bodyBudget = Math.max(256, max - header.length);
  // Trim the least important sections first until it fits within maxChars.
  let out = render();
  const byPriority = [...sections].sort((a, b) => a.priority - b.priority);
  for (let guard = 0; out.length > bodyBudget && guard < 500; guard++) {
    const target = byPriority.find((s) => s.lines.length > s.keep);
    if (!target) break;
    // Drop the oldest/least relevant half of the removable lines (lists are newest first except directives).
    const removable = target.lines.length - target.keep;
    const drop = Math.max(1, Math.ceil(removable / 2));
    if (target.title.startsWith("Directives")) {
      target.lines.splice(0, drop); // oldest directives first
    } else {
      target.lines.splice(target.lines.length - drop, drop);
    }
    out = render();
  }
  // Second pass: if keep floors alone still exceed maxChars, trim lower-priority sections below keep first
  // (keeping at least 2 findings/closed-doors if space allows, and never dropping priority-10 Handoff/State/Standing rules first).
  const minFloor = (s: Section) =>
    s.title.startsWith("Handoff") || s.title === "State" || s.title.startsWith("Standing rules")
      ? s.lines.length
      : s.title.startsWith("Closed doors") || s.title.startsWith("Findings")
        ? 2
        : 0;
  for (let guard = 0; out.length > bodyBudget && guard < 500; guard++) {
    const target = byPriority.find((s) => s.lines.length > minFloor(s));
    if (!target) break;
    target.lines.pop();
    out = render();
  }
  if (out.length > bodyBudget) out = trim(out, bodyBudget);
  return header + out;
}
