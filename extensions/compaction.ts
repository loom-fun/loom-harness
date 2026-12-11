/**
 * Smart compaction for long optimization sessions.
 *
 * - Watches context size at each turn end and applies `lib/compaction.ts`'s
 *   policy: at a safe boundary, ask for a checkpoint (findings + handoff
 *   recorded with `loom_note`), then compact.
 * - Supplies the compaction summary itself, built from the ledger, the user's own
 *   messages and the harness state, whenever a fresh handoff exists. Otherwise
 *   pi's default summary runs and the same state is injected right after.
 * - Registers `loom_note`, the model's way to write things down that must
 *   survive compaction.
 */

import { track as findTrack, trackSummary, tracks } from "../lib/tracks.ts";
import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { CHECKPOINT_MESSAGE, CHECKPOINT_RESEND, afterCompaction, SUMMARY_HEADER, type PolicyState, buildSummary, clearCompacting, decide, decideIdle, harnessCompacting, markCompacting, recordNote } from "../lib/compaction.ts";
import { checkEvidence } from "../lib/evidence.ts";
import { backingOffUntil, requestHarnessSummary, takeHarnessSummaryRequest } from "../lib/supervise.ts";
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { inFlight } from "../lib/queue.ts";
import { emitEvent } from "../lib/events.ts";
import { holdsWork } from "../lib/pause.ts";
import { standingRules } from "../lib/inbox.ts";
import { formatQueue, items } from "../lib/workqueue.ts";
import { appendClosedDoor, closedDoorsForQueueItem } from "../lib/closeddoors.ts";
import { analyseLever, doorFromNote, leverAdvice, rulesNowInForce } from "../lib/levernotes.ts";
import { recordRecipe } from "../lib/recipes.ts";
import { traceEmit } from "../lib/shared.ts";
import { budgetLeftMin, readState } from "../lib/state.ts";
import { typicalTrialMinutes } from "../lib/submit.ts";
import { withFeature } from "../lib/features.ts";

const asList = (v: unknown): string[] => (v instanceof Set ? [...v] : Array.isArray(v) ? v : []).map(String);

const userTexts = (entries: any[]): string[] =>
  entries
    .filter((e) => e?.type === "message" && e.message?.role === "user")
    .map((e) => {
      const c = e.message.content;
      return typeof c === "string" ? c : Array.isArray(c) ? c.map((x: any) => x?.text ?? "").join("\n") : "";
    });

/**
 * A lever or idea note's family, source class and roof (recorded on its row), and after recording: its closed door when
 * rejected and the advice (matching doors, roof, rules). Computed before the row is written so it never matches itself.
 */
function leverNote(c: LoomConfig, into: Ledger, note: any): { fields: Record<string, unknown>; after: (e: { id: string; ts: string }) => string[] } {
  const p = { lever: note.lever, text: String(note.text ?? ""), target: note.target, outcome: note.kind === "idea" ? "open" : (note.outcome ?? "open"), source: note.source, mechanism: note.mechanism, roofPct: note.roofPct, stage: note.stage } as const;
  const a = analyseLever(c, into, p);
  const proposal = note.kind === "idea" || p.outcome === "open";
  const advice = leverAdvice(c, into, p, a, { proposal });
  const fields = { ...a.fields, ...(note.kind === "lever" && p.outcome === "kept" && typeof note.gainPct === "number" ? { gainPct: note.gainPct } : {}) };
  return {
    fields,
    after: (e) => {
      if (note.kind === "lever" && p.outcome === "rejected" && c.closedDoors.notes) {
        appendClosedDoor(c, doorFromNote(c, { trial: `note:${e.id}`, lever: note.lever, text: p.text, ts: e.ts, stage: a.fields.stage, roofPct: a.fields.roofPct, mechanism: note.mechanism }));
      }
      // A keep is a recipe other projects may reuse (lib/recipes.ts).
      if (note.kind === "lever" && p.outcome === "kept") recordRecipe(c, { lever: note.lever, text: p.text, gainPct: note.gainPct, ts: e.ts });
      // A non-keep may put the streak or family rule in force for the next lever: say so now, at the decision.
      if (note.kind === "lever" && (p.outcome === "rejected" || p.outcome === "inconclusive")) return [...advice, ...rulesNowInForce(c, into, a)];
      return advice;
    },
  };
}

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("compaction", piBase);
  let cfg: LoomConfig;
  let ledger: Ledger;
  let policy: LoomConfig["compaction"];
  let turn = 0;
  let lastCompactionTurn = -1000;
  let lastCompactionIso = "";
  let recentTools: string[][] = [];
  let checkpointAt: number | undefined;
  /** When the checkpoint was requested, and whether it was sent twice: kept in the state directory across restarts. */
  let checkpointIso = "";
  let checkpointResent = false;
  let rules = "";
  let lastCtxTokens = 0;
  /** A compaction this extension started and that has not finished: no second decision meanwhile. */
  let compactionInFlight = false;

  const checkpointFile = () => path.join(cfg.stateDir, "checkpoint.json");
  const saveCheckpoint = () => {
    if (!checkpointIso) fs.rmSync(checkpointFile(), { force: true });
    else {
      fs.mkdirSync(cfg.stateDir, { recursive: true });
      fs.writeFileSync(checkpointFile(), JSON.stringify({ at: checkpointIso, resent: checkpointResent }));
    }
  };
  /** A handoff is fresh only if it was written after the last compaction and after the checkpoint request. */
  const handoffFresh = () => {
    const h = ledger.notes(["handoff"])[0];
    return !!h && h.ts > lastCompactionIso && h.ts >= checkpointIso;
  };

  pi.on("session_start", (_event, ctx) => {
    cfg = loadConfig(ctx.cwd);
    ledger = new Ledger(cfg.ledgerPath);
    policy = cfg.compaction;
    turn = 0;
    lastCompactionTurn = -1000;
    // After a restart or reload: the session's own last compaction (else the last handoff ever written would count as
    // fresh), and a checkpoint request still open.
    const entries: any[] = ctx?.sessionManager?.getBranch?.() ?? [];
    lastCompactionIso = entries.filter((e) => e?.type === "compaction").map((e) => String(e.timestamp ?? "")).sort().at(-1) ?? "";
    recentTools = [];
    checkpointAt = undefined;
    checkpointIso = "";
    checkpointResent = false;
    try {
      const c = JSON.parse(fs.readFileSync(checkpointFile(), "utf-8"));
      if (typeof c.at === "string" && c.at > lastCompactionIso) {
        checkpointIso = c.at;
        checkpointResent = !!c.resent;
        checkpointAt = 0; // still open: its resend counts from this session's turns
      }
    } catch {
      // none open
    }
    lastCtxTokens = 0;
    compactionInFlight = false;
    try {
      rules = fs.readFileSync(path.resolve(import.meta.dirname, "../config/AGENTS.loom.md"), "utf-8");
    } catch {
      rules = "";
    }
  });

  // loom_note is the agent's way to record what it learned; the streak rule depends on it, so it stays on.
  piBase.registerTool({
    name: "loom_note",
    label: "Loom note",
    description:
      "Write something down so it survives compaction. kind finding/gotcha/decision: a hard-won fact (under 600 chars, with evidence like file:line). kind lever: your conclusion on a lever with outcome kept/rejected/inconclusive and the MEASURED reason in text (name the kernels as @name; for a reject, say where it died and add HELD-FIXED:, NEGATIVES: and DISPROOF: lines when you know them: it becomes a closed door other lanes see); outcome open proposes one. kind handoff: goal, what you were doing, next three steps (only when asked for a checkpoint). kind idea: an optimization idea of your own, with target (the kernel or family) and the reasoning from the profile; record ideas before reading leads. kind ceiling: a measured fraction of a kernel's hardware ceiling (target, ceilingPct, evidence): it replaces the ranking's estimate.",
    parameters: Type.Object({
      kind: StringEnum(["finding", "gotcha", "decision", "handoff", "lever", "idea", "ceiling"] as const),
      target: Type.Optional(Type.String({ description: "kind idea: the kernel or family it targets (e.g. g_ink_moe_gu); kind ceiling: the kernel or family measured" })),
      ceilingPct: Type.Optional(Type.Number({ description: "kind ceiling: measured percent of its bandwidth or compute ceiling (from a microbenchmark or roofline, with the numbers in evidence). At 95% or more the kernel is closed in the ranking" })),
      expectedGainPct: Type.Optional(Type.Number({ description: "kind idea: the end-to-end gain you expect, percent (for levers with no single hot spot, e.g. draft acceptance)" })),
      metric: Type.Optional(Type.String({ description: "kind idea: the metric of expectedGainPct (default dec_tps)" })),
      text: Type.Optional(Type.String({ description: "The note, or the measured reason for a lever outcome" })),
      lever: Type.Optional(Type.String({ description: "Lever name (kind lever)" })),
      outcome: Type.Optional(StringEnum(["kept", "rejected", "inconclusive", "open"] as const)),
      evidence: Type.Optional(Type.String({ description: "file:line, ledger id or number that supports it" })),
      mechanism: Type.Optional(Type.String({ description: "kind lever or idea: what is new about this lever's mechanism (one paragraph). Answers a matching closed door (what differs) and the streak and family rules; kept in the ledger" })),
      stage: Type.Optional(Type.String({ description: "kind lever, rejected: the stage it died at (e.g. microbench rung (d), 3-pair ABBA, gate); read from the text when omitted" })),
      source: Type.Optional(StringEnum(["spec-decode", "reference", "algorithmic", "kernel", "other"] as const, { description: "kind lever or idea: where the idea comes from (read from the text when omitted)" })),
      roofPct: Type.Optional(Type.Number({ description: "kind lever or idea on a kernel: its current percent of roof (bandwidth or compute) from the latest profile or microbenchmark" })),
      gainPct: Type.Optional(Type.Number({ description: "kind lever, kept: the end-to-end gain, percent" })),
      supersedes: Type.Optional(Type.String({ description: "Id of an earlier note this replaces" })),
      artifact: Type.Optional(Type.String({ description: "The results file that backs a quality number in the note (KL, TV, n/N identical, bit-identical, lossless): required for such a claim; its hash is recorded" })),
      track: Type.Optional(Type.String({ description: "A track of this main (tracks in loom-distro.json): record it in that lane's ledger, where the track's history lives; omit for this workspace" })),
    }),
    async execute(_id, params, _signal, _update, ctx: any) {
      const main = loadConfig(ctx?.cwd ?? process.cwd());
      const t = findTrack(main, (params as any).track);
      const c = t ? t.cfg : main;
      if (!ledger) ledger = new Ledger(main.ledgerPath);
      const into = t ? new Ledger(c.ledgerPath) : ledger;
      // A quality number needs its artifact (quality.evidence); a named artifact is hashed either way.
      let artifact: { path: string; sha256: string; bytes: number } | undefined;
      if (c.quality.evidence || (params as any).artifact) {
        const ev = checkEvidence(c.workspace, `${params.text ?? ""} ${params.evidence ?? ""}`, (params as any).artifact);
        if (!ev.ok) {
          if (c.quality.evidence) throw new Error(`not recorded: ${ev.why}`);
        } else artifact = ev.artifact;
      }
      const { track: _track, ...note } = params as any;
      // Lever and idea notes are the lanes' trial record (lib/levernotes.ts): family, doors, roof, rules. Soft advice.
      const lev = note.kind === "lever" || note.kind === "idea" ? leverNote(c, into, note) : undefined;
      const e = recordNote(into, { ...note, artifact, ...(lev?.fields ?? {}) });
      const advice = lev ? lev.after(e) : [];
      traceEmit("note", { id: e.id, kind: params.kind, lever: params.lever, outcome: params.outcome, chars: (params.text ?? "").length, ...(t ? { track: t.name } : {}), ...(advice.length ? { advice: advice.length } : {}) });
      const counts = `${t ? `track ${t.name}: ` : ""}${into.notes().length} notes, ${into.levers().length} levers`;
      return { content: [{ type: "text", text: `recorded ${e.id} (${counts})${advice.length ? `\n${advice.join("\n")}` : ""}` }], details: { id: e.id } };
    },
  });

  // Compacting in the middle of a run aborts that run: mark it (the supervisor must not read the abort as the
  // agent stopping) and resume the agent when the compaction is done. A compaction while idle, before a long wait,
  // resumes it too (compaction.resumeIdle): waiting for a result is no reason not to prepare the next candidate. Neither
  // resumes when the handoff says "BLOCKED: reason"; that is raised as an idle event instead.
  const act = async (ctx: any, d: ReturnType<typeof decide>, ctxTokens: number, midRun = true) => {
    traceEmit("compaction_plan", { action: d.action, why: (d as any).why, ctxTokens, turn, turnsSince: turn - lastCompactionTurn, midRun, handoffFresh: handoffFresh(), checkpointAt: checkpointIso || undefined });
    if (d.action === "checkpoint") {
      if (d.resend) checkpointResent = true;
      else {
        checkpointAt = turn;
        checkpointIso = new Date().toISOString();
      }
      saveCheckpoint();
      pi.sendMessage({ customType: "loom-checkpoint", content: d.resend ? CHECKPOINT_RESEND : CHECKPOINT_MESSAGE, display: true }, { deliverAs: "steer", triggerTurn: true });
    } else if (d.action === "compact") {
      // The emergency backstop (no finished handoff, context near pi's own auto-compaction): the ledger summary, and an
      // incident, because it should not happen.
      if (d.emergency) {
        requestHarnessSummary(cfg.stateDir);
        emitEvent(cfg, "incident", `emergency compaction: ${d.why}; the harness's ledger summary is used`, { ctxTokens });
      }
      markCompacting(cfg.stateDir, midRun);
      compactionInFlight = true;
      // The callbacks can run after the session was replaced (a reload, a restart): any use of the old ctx or pi then
      // throws, and an uncaught exception kills pi (2026-11-25 18:19). Nothing here may throw.
      const quiet = (f: () => void) => {
        try {
          f();
        } catch (e) {
          traceEmit("compaction_plan", { action: "callback-after-session-change", error: String((e as Error)?.message ?? e).slice(0, 200) });
        }
      };
      const resume = (what: string) => {
        compactionInFlight = false;
        quiet(() => clearCompacting(cfg.stateDir));
        quiet(() => {
          const active = items(cfg.stateDir).find((x) => x.status === "active");
          const closedDoors = closedDoorsForQueueItem(cfg, active, 6);
          const next = afterCompaction({
            midRun,
            resumeIdle: policy.resumeIdle !== false,
            handoff: ledger.notes(["handoff"])[0]?.text,
            what,
            closedDoors,
            queueItem: active ? `${active.id} ${active.title}` : undefined,
          });
          traceEmit("compaction_plan", { action: next.message ? "resume" : next.blocked ? "blocked" : "no-resume", midRun });
          const go = () => pi.sendMessage({ customType: "loom-resume", content: next.message!, display: true }, { deliverAs: "followUp", triggerTurn: true });
          // supervise.transientBackoff: while the provider is erroring the resume waits for the retry time too.
          const until = next.message ? backingOffUntil(cfg.stateDir, cfg.supervise?.transientBackoff) : undefined;
          if (next.message && until) setTimeout(() => quiet(go), until - Date.now());
          else if (next.message) go();
          else if (next.blocked) emitEvent(cfg, "idle", `compacted; not resumed, the handoff says BLOCKED: ${next.blocked}`);
        });
      };
      ctx.compact({
        onComplete: () => {
          quiet(() => ctx.ui?.notify?.("Compacted with a structured summary", "info"));
          resume("Compaction is done");
        },
        onError: (e: Error) => {
          quiet(() => ctx.ui?.notify?.(`Compaction failed: ${e?.message}`, "error"));
          resume(`Compaction failed (${String(e?.message ?? e).slice(0, 120)})`);
        },
      });
    }
  };

  pi.on("turn_end", async (event: any, ctx: any) => {
    turn++;
    const m = event?.message ?? {};
    const names = (Array.isArray(m.content) ? m.content : []).filter((b: any) => b?.type === "toolCall").map((b: any) => String(b.name));
    recentTools.push(names);
    if (recentTools.length > 4) recentTools.shift();
    const u = m.usage ?? {};
    const ctxTokens = Number(u.input ?? 0) + Number(u.cacheRead ?? 0);
    if (!ctxTokens || m.stopReason === "error" || m.stopReason === "aborted") return;
    lastCtxTokens = ctxTokens;
    const st: PolicyState = {
      ctxTokens,
      turn,
      lastCompactionTurn,
      recentTools,
      checkpointRequestedAtTurn: checkpointAt,
      handoffFresh: handoffFresh(),
      busy: !!readState(cfg.stateDir).busy,
      checkpointResent,
      pending: !!ctx?.hasPendingMessages?.(),
    };
    const d = decide(policy, st);
    if (compactionInFlight || harnessCompacting(cfg.stateDir)) return; // one compaction at a time
    if (d.action !== "none") await act(ctx, d, ctxTokens);
  });

  // The agent stopped and is waiting: if the wait will outlast the prompt cache, compact now rather than re-send the
  // whole context uncached when the result arrives.
  pi.on("agent_end", async (_event: any, ctx: any) => {
    if (!cfg || !lastCtxTokens) return;
    if (holdsWork(cfg.stateDir)) return; // a pause compacts once, through the supervisor; nothing may wake the agent
    const flight = inFlight(cfg.stateDir);
    const typical = typicalTrialMinutes(ledger);
    let remainingMin: number | undefined;
    if (flight.length && typical !== undefined) {
      const oldest = Math.min(...flight.map((q) => Date.parse(q.frozen.submittedAt)));
      remainingMin = typical * flight.length - (Date.now() - oldest) / 60_000;
    }
    const d = decideIdle(policy, {
      ctxTokens: lastCtxTokens,
      turn,
      lastCompactionTurn,
      inFlight: flight.length,
      remainingMin,
      pending: !!ctx?.hasPendingMessages?.(),
      checkpointRequestedAtTurn: checkpointAt,
      handoffFresh: handoffFresh(),
    });
    if (compactionInFlight || harnessCompacting(cfg.stateDir)) return; // one compaction at a time
    if (d.action !== "none") await act(ctx, d, lastCtxTokens, false);
  });

  pi.on("session_before_compact", async (event: any) => {
    // The transient-error ladder asked for this compaction: the ledger summary even without a fresh handoff (a model
    // summary would send the offending content again).
    // One summary, ours: the harness's ledger summary whenever compaction is on (with the handoff only if it is fresh),
    // never a model-written one instead of it.
    const forced = !!cfg && takeHarnessSummaryRequest(cfg.stateDir);
    if (!forced && !policy.enabled) {
      traceEmit("compaction_plan", { action: "default-summary", why: "disabled", reason: event?.reason });
      return undefined;
    }
    const fresh = handoffFresh();
    const prep = event.preparation ?? {};
    const state = readState(cfg.stateDir);
    let dirty: string[] = [];
    try {
      const git = new Git(defaultRunner, cfg.workspace, cfg.source);
      if (await git.isRepo()) dirty = await git.changedFiles();
    } catch {
      // no git: the section is simply empty
    }
    const readFiles = asList(prep.fileOps?.read ?? prep.fileOps?.readFiles);
    const modifiedFiles = [...new Set([...asList(prep.fileOps?.edited), ...asList(prep.fileOps?.written), ...asList(prep.fileOps?.modifiedFiles)])];
    const active = items(cfg.stateDir).find((x) => x.status === "active");
    const summary = buildSummary({
      userMessages: userTexts(event.branchEntries ?? []),
      // Standing rules (rules.jsonl) and AGENTS.loom.md are already injected in the system prompt; do not repeat them here.
      queue: formatQueue(items(cfg.stateDir), { detail: true, all: false }),
      ledger,
      champion: state.champion ? { label: state.champion.label, metrics: state.champion.metrics, env: state.champion.env } : undefined,
      targets: state.targets,
      budget: state.budget ? { leftMin: budgetLeftMin(state), totalMin: state.budget.totalMin } : undefined,
      dirtyFiles: dirty.filter((f) => !f.startsWith(".loom-distro")),
      readFiles,
      modifiedFiles,
      closedDoors: closedDoorsForQueueItem(cfg, active, 6),
      includeHandoff: fresh,
      tracks: tracks(cfg).map(trackSummary),
    });
    traceEmit("compaction_plan", { action: "custom-summary", chars: summary.length, reason: event.reason, tokensBefore: prep.tokensBefore, handoffFresh: fresh, forced });
    return {
      compaction: {
        summary,
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: prep.tokensBefore,
        details: { readFiles, modifiedFiles, by: "loom-distro" },
      },
    };
  });

  pi.on("session_compact", async (event: any) => {
    compactionInFlight = false;
    lastCompactionTurn = turn;
    lastCompactionIso = new Date().toISOString();
    checkpointAt = undefined;
    checkpointIso = "";
    checkpointResent = false;
    saveCheckpoint();
    recentTools = [];
    lastCtxTokens = 0;
    // What was stored decides, not who answered: another extension's summary can win over ours (the last handler with
    // a result wins: pi-cached-compaction replaced it in 11 of 13 compactions on 2026-11-25).
    const stored = String(event?.compactionEntry?.summary ?? "");
    const ours = stored ? stored.startsWith(SUMMARY_HEADER) : !!event?.fromExtension;
    emitEvent(cfg, "compacted", ours ? "compacted with the harness summary" : "compacted with another summary and the harness state added");
    traceEmit("compaction_stored", { ours, chars: stored.length || undefined });
    if (ours) return;
    if (stored) emitEvent(cfg, "incident", `the compaction stored another summary (${stored.length} chars, starting "${stored.slice(0, 60).replace(/\n/g, " ")}") instead of the harness's: the harness state was added as a message`, { chars: stored.length });
    // pi's own summary ran: add the harness state it cannot know.
    const state = readState(cfg.stateDir);
    const pack = buildSummary({
      userMessages: [],
      queue: formatQueue(items(cfg.stateDir), { detail: true, all: false }),
      ledger,
      champion: state.champion ? { label: state.champion.label, metrics: state.champion.metrics, env: state.champion.env } : undefined,
      targets: state.targets,
      budget: state.budget ? { leftMin: budgetLeftMin(state), totalMin: state.budget.totalMin } : undefined,
      includeHandoff: false,
      maxChars: 8000,
      tracks: tracks(cfg).map(trackSummary),
    });
    pi.sendMessage({ customType: "loom-orientation", content: pack, display: false }, { deliverAs: "nextTurn" });
  });

  pi.registerCommand("loom-compact", {
    description: "Compact now with a checkpoint (default), or `/loom-compact now` to skip it",
    handler: async (args, ctx: any) => {
      if ((args ?? "").trim() === "now") {
        ctx.compact({});
        return;
      }
      checkpointAt = turn;
      checkpointIso = new Date().toISOString();
      checkpointResent = false;
      saveCheckpoint();
      pi.sendMessage({ customType: "loom-checkpoint", content: CHECKPOINT_MESSAGE, display: true }, { deliverAs: "steer", triggerTurn: true });
      ctx.ui.notify("Checkpoint requested; compaction follows once the handoff is written.", "info");
    },
  });
}
