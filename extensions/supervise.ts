/**
 * Supervision without a human watching the pane (docs/supervision.md).
 *
 * - Delivers the inbox (`loom-pi tell`): now as a steer, next as a follow-up, after once the current queue item is
 *   finished.
 * - `loom_queue` (work the user's queue) and `loom_ask_user` (a question that stops auto-continue and wakes the user).
 * - At the end of each run: continue the queue, or raise an event (question, idle, queue-empty, stalled, stopped).
 * - Watchdog: a tool call or trial far past its usual time raises long-tool or stalled.
 * - Reacts to events: starts the scouts on a plateau or when the hottest kernel changes, and wakes the overseer
 *   (a companion model, off by default) on the configured events.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveCompanions, prepare, saveBrief } from "../lib/companion.ts";
import { HARNESS_ROOT, type LoomConfig, fillTemplate, loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { type LoomEvent, emitEvent, eventCursor, formatEvent, readEvents } from "../lib/events.ts";
import { withFeature } from "../lib/features.ts";
import { formatMessage, post, standingRules, take, wakeDue } from "../lib/inbox.ts";
import { trackJobsRunning, workerJobs } from "../lib/tracks.ts";
import { endBlock, formatBlock, readBlock, recordBlock, writeBlock } from "../lib/block.ts";
import { execFile } from "node:child_process";
import { highValue, leadLocked, rankCandidates } from "../lib/creativity.ts";
import { checkGuardInputs } from "../lib/doctor.ts";
import { DEFAULT_PROMPT, applyPrompt, limitsSection, loadPrompt } from "../lib/prompt.ts";
import { deviceKey, floorsFrom, readCalibration } from "../lib/calibrate.ts";
import { sdkVersion } from "../lib/conditions.ts";
import { opportunityMap } from "../lib/opportunity.ts";
import { calibration, latestForecasts, rankPlan, rankerQuestion, storeForecasts } from "../lib/ranker.ts";
import { leadStates } from "../lib/leads.ts";
import { JobStore } from "../lib/jobs.ts";
import { Ledger } from "../lib/ledger.ts";
import { overseerQuestion, parseOverseer } from "../lib/overseer.ts";
import { harnessCompacting } from "../lib/compaction.ts";
import { autoReleaseTick } from "../lib/autorelease.ts";
import { PAUSE_MESSAGE, clearPause, ensureRunners, heartbeat, holdsWork, readPause, runnerJobs, writePause } from "../lib/pause.ts";
import { readState, updateState } from "../lib/state.ts";
import { inFlight, queued, running } from "../lib/queue.ts";
import { dirtyRefusal, recordLoaded } from "../lib/version.ts";
import { traceEmit } from "../lib/shared.ts";
import { type TrialExpectations, type TrialRun, trialExpectations, trialStalls } from "../lib/supervise.ts";
import { KEEP_FED, TRANSIENT_ORIENT, TRANSIENT_RESUME, TRANSIENT_RETRY, backingOffUntil, backoffMs, readTransient, transientWindowMs, requestHarnessSummary, writeTransient, type Running, decideEnd, overdue, reloadDue, reloadPending, takeReload, takeResume } from "../lib/supervise.ts";
import { activeItem, finishItem, formatQueue, itemText, items, nextOpen, queueVersion, startItem } from "../lib/workqueue.ts";
import { type StuckCall, detectLoop, stuckCall } from "../lib/stuck.ts";
import { doneLine, nextGoal, takeBacklog } from "../lib/neverpark.ts";
import { formatArtifact, landed, parseArtifact, places } from "../lib/lanewait.ts";

const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });
const PROGRESS_TOOLS = new Set(["edit", "write", "clone_block", "replace_range", "loom_try", "loom_submit", "loom_note", "loom_revert", "loom_finish"]);

interface Memo {
  lastScoutMs?: number;
  lastOverseerMs?: number;
  emptyVersion?: number;
  lastRankMs?: number;
  lastFullRankMs?: number;
  rankChampion?: string;
  /** Candidates already sent to the ranker (one it would not forecast is not sent again until a full ranking). */
  rankTried?: string[];
  /** Never park (lib/neverpark.ts): hot spots and re-measures already pulled. */
  parkPulled?: string[];
  /** The queue version at which the lane said its "Done when" was met: no pulls until the queue changes. */
  doneVersion?: number;
}

const NEVER_PARK = "never-park";
/** The lane's names a backlog line may address (`@name`): its workspace and its mail role. */
const laneNames = (cfg: LoomConfig) => [path.basename(cfg.workspace), process.env.LOOM_MAIL_ROLE].filter((x): x is string => !!x);

/** Why the worker should profile first: no loom_profile since the last keep, or none in the last 3 trials. */
export function profileHint(st: ReturnType<typeof readState>): string | undefined {
  const lp = st.lastProfile;
  if (!st.champion) return undefined;
  if (!lp) return "no loom_profile yet";
  if (st.champion.ts && Date.parse(lp.at) < Date.parse(st.champion.ts)) return `none since ${st.champion.label} was kept`;
  const n = (st.trialSeq ?? 0) - lp.trialSeq;
  return n >= 3 ? `the last was ${n} trials ago` : undefined;
}

export default function (piBase: ExtensionAPI) {
  // Helpers (companions, scouts, subagents: PI_SUBAGENT_*) load every extension too. The supervisor is the primary
  // session's alone: a helper must not take the user's inbox messages, decide the worker's run ends, raise its events or
  // record itself as the session's code version (helpers overwrote state.loaded.session on 2026-11-24).
  if (process.env.PI_SUBAGENT_DEPTH || process.env.PI_SUBAGENT_NAME) return;
  const pi = withFeature("supervise", piBase);
  let cfg: LoomConfig;
  let ledger: Ledger;
  let store: JobStore;
  let ctxRef: any;
  let timer: NodeJS.Timeout | undefined;
  let cursor = 0;
  let askedUser = false;
  /** A loom_ask_user question the user has not answered: no auto-continue until they reply (typed input or an inbox message). */
  let questionOpen = false;
  let lastHaltCheck = 0;
  let lastArtifactCheck = 0;
  let haltCheckInFlight = false;
  let progress = 0;
  let lastMark: string | undefined;
  let idleContinues = 0;
  /** The progress mark at the last keep-fed nudge: no second nudge until something moves. */
  let fedMark: string | undefined;
  /** The progress mark at the last never-park goal: a goal that changed nothing is not followed by another. */
  let pullMark: string | undefined;
  /** Why the agent is idle: finished (wake it for new queue items), or waiting on the user or stuck (leave it). */
  let idleBecause: "finished" | "waiting" | undefined;
  /** Lead ids seen so far: a new card that takes the top of the ranking is announced once. */
  let knownLeads = new Set<string>();
  /** A blocking dialog in the pane (an extension's confirm or select): nobody away can answer it. */
  let dialog: { kind: string; title?: string; since: number; reported?: boolean } | undefined;
  const tools = new Map<string, Running>();
  /** The stuck detector (lib/stuck.ts): recent finished calls, the args of those in flight, the loop steered. */
  let history: StuckCall[] = [];
  const callArgs = new Map<string, unknown>();
  let loop: { key: string; count: number; stalled?: boolean } | undefined;
  /** When the agent's last run ended (or the session started idle); none while it runs. */
  let idleAt: number | undefined;
  const reported = new Set<string>();
  const jobs = new Map<string, { kind: "scout" | "overseer" | "ranker"; file?: string; ids?: string[] }>();

  const memoFile = () => path.join(cfg.stateDir, "supervise.json");
  const memo = (): Memo => {
    try {
      return JSON.parse(fs.readFileSync(memoFile(), "utf-8"));
    } catch {
      return {};
    }
  };
  const setMemo = (m: Partial<Memo>) => {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.writeFileSync(memoFile(), JSON.stringify({ ...memo(), ...m }));
  };
  const mark = () => {
    let size = 0;
    try {
      size = fs.statSync(cfg.ledgerPath).size;
    } catch {
      // no ledger yet
    }
    return `${size}:${queueVersion(cfg.stateDir)}:${progress}`;
  };
  const send = (customType: string, content: string, deliverAs: "steer" | "followUp") => {
    // Messages from the user (loom-pi tell) are the answer to an open question.
    if (customType === "loom-inbox") questionOpen = false;
    pi.sendMessage({ customType, content, display: true }, { deliverAs, triggerTurn: true });
  };
  // supervise.transientBackoff: while the provider is erroring, one harness nudge waits for the retry time (the latest
  // decision replaces an earlier one; any settled run cancels it). It goes only to an idle agent with nothing pending.
  let backoffTimer: NodeJS.Timeout | undefined;
  const clearBackoff = () => {
    clearTimeout(backoffTimer);
    backoffTimer = undefined;
  };
  const afterBackoff = (what: string, fn: () => void, atMs?: number) => {
    const until = atMs ?? backingOffUntil(cfg.stateDir, cfg.supervise.transientBackoff);
    if (until === undefined || until <= Date.now()) return fn();
    clearBackoff();
    traceEmit("supervise", { phase: "transient-backoff", what, until: new Date(until).toISOString(), waitMin: Number(((until - Date.now()) / 60_000).toFixed(1)) });
    backoffTimer = setTimeout(() => {
      backoffTimer = undefined;
      try {
        if (holdsWork(cfg.stateDir) || !ctxRef?.isIdle?.() || ctxRef?.hasPendingMessages?.()) {
          traceEmit("supervise", { phase: "transient-backoff", what, skipped: "the agent is busy or paused: its run's end decides" });
          return;
        }
        fn();
      } catch (e) {
        traceEmit("supervise", { phase: "transient-backoff", what, error: String((e as Error)?.message ?? e).slice(0, 200) });
      }
    }, until - Date.now());
  };

  /* ---------------------------------------------------------------------------------------- */
  /* reactions to events: scouts and the overseer                                             */

  const startScout = (why: string) => {
    if (!cfg.scout.model || [...jobs.values()].some((j) => j.kind === "scout")) return;
    const name = `supervise-scout-${Date.now().toString(36)}`;
    // The research planner first (Opus reads the run and writes the brief), when it is on.
    store.start({ name, cmd: `${fillTemplate(cfg.supervise.scoutCmd, {})}${cfg.research.enabled ? " --plan" : ""}`, cwd: cfg.workspace });
    jobs.set(name, { kind: "scout" });
    setMemo({ lastScoutMs: Date.now() });
    emitEvent(cfg, "scout", `started the scouts: ${why}`);
  };

  const startOverseer = async (ev: LoomEvent) => {
    const o = cfg.supervise.overseer;
    const c = resolveCompanions(cfg)[o.companion];
    if (!c || [...jobs.values()].some((j) => j.kind === "overseer")) return;
    if (Date.now() - (memo().lastOverseerMs ?? 0) < o.minIntervalMin * 60_000) return;
    setMemo({ lastOverseerMs: Date.now() });
    const recent = readEvents(cfg.stateDir).slice(-12).map(formatEvent);
    const prep = await prepare(defaultRunner, cfg, ledger, c, { name: c.name, question: overseerQuestion(ev, recent) });
    if (prep.cached !== undefined) return applyOverseer(prep.cached);
    saveBrief(prep);
    const req = path.join(cfg.stateDir, "companion", `${prep.id}.req.json`);
    fs.writeFileSync(req, JSON.stringify({ workspace: cfg.workspace, name: c.name, id: prep.id }));
    const name = `supervise-overseer-${prep.id.slice(0, 6)}`;
    store.start({ name, cmd: `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/companion-run.mjs" "${req}"`, cwd: cfg.workspace });
    jobs.set(name, { kind: "overseer", file: prep.file });
    traceEmit("overseer", { phase: "started", on: ev.type, job: name });
  };

  // The ranker: forecasts for the open candidates (lib/ranker.ts), when something new is there to rank.
  const maybeRank = async () => {
    const r = cfg.ranker;
    if (!r.enabled || [...jobs.values()].some((j) => j.kind === "ranker")) return;
    const m = memo();
    const now = Date.now();
    if (now - (m.lastRankMs ?? 0) < r.minIntervalMin * 60_000) return;
    const champion = readState(cfg.stateDir).champion?.label;
    const all = rankCandidates(cfg.stateDir, ledger, cfg, champion);
    // New candidates alone; the whole set when the champion changed or everyH passed (lib/ranker.ts rankPlan).
    const plan = rankPlan(all, latestForecasts(cfg.stateDir), champion, m, now, r);
    if (!plan) return;
    const c = resolveCompanions(cfg)[r.companion];
    if (!c) return;
    const cands = plan.cands;
    const tried = plan.full ? cands.map((x) => x.id) : [...(m.rankTried ?? []), ...cands.map((x) => x.id)];
    setMemo({ lastRankMs: now, rankChampion: champion, ...(plan.full ? { lastFullRankMs: now } : {}), rankTried: tried.slice(-2000) });
    traceEmit("ranker", { phase: "plan", full: plan.full, why: plan.why, candidates: cands.length });
    const question = rankerQuestion(cfg, ledger, opportunityMap(cfg, ledger), cands, calibration(ledger, cfg.stateDir));
    const prep = await prepare(defaultRunner, cfg, ledger, c, { name: c.name, question });
    if (prep.cached !== undefined) return applyRanking(prep.cached, cands.map((x) => x.id));
    saveBrief(prep);
    const req = path.join(cfg.stateDir, "companion", `${prep.id}.req.json`);
    fs.writeFileSync(req, JSON.stringify({ workspace: cfg.workspace, name: c.name, id: prep.id }));
    const name = `supervise-ranker-${prep.id.slice(0, 6)}`;
    store.start({ name, cmd: `node --disable-warning=ExperimentalWarning "${HARNESS_ROOT}/scripts/companion-run.mjs" "${req}"`, cwd: cfg.workspace });
    jobs.set(name, { kind: "ranker", file: prep.file, ids: cands.map((x) => x.id) });
    traceEmit("ranker", { phase: "started", candidates: cands.length, job: name });
  };

  const applyRanking = (answer: string, ids: string[]) => {
    const r = storeForecasts(cfg.stateDir, answer, new Set(ids));
    const top = rankCandidates(cfg.stateDir, ledger, cfg, readState(cfg.stateDir).champion?.label).filter((c) => !c.masked).slice(0, 3);
    emitEvent(cfg, "ranked", `forecast ${r.stored.length} of ${ids.length} candidates${r.refused.length ? ` (${r.refused.length} refused)` : ""}; top: ${top.map((c) => `${c.id} ${c.score.toFixed(3)}`).join(", ")}`, { stored: r.stored.length, refused: r.refused });
  };

  const applyOverseer = (answer: string) => {
    const a = parseOverseer(answer);
    traceEmit("overseer", { phase: "answered", action: a.action, chars: a.message.length });
    if (a.action === "steer") {
      send("loom-overseer", `From the overseer (a second model reviewing progress; the user's messages, rules and queue take precedence): ${a.message}`, "steer");
      emitEvent(cfg, "overseer", `steered the agent: ${a.message}`);
    } else if (a.action === "tell-user") emitEvent(cfg, "overseer", a.message);
    else if (a.action === "scout") startScout(`the overseer asked: ${a.message}`);
  };

  const react = async (ev: LoomEvent) => {
    const s = cfg.supervise;
    const hotChanged = (ev.type === "kept" || ev.type === "fix") && ev.data?.top && ev.data?.prevTop && ev.data.top !== ev.data.prevTop;
    if (s.autoScout && (ev.type === "plateau" || hotChanged) && Date.now() - (memo().lastScoutMs ?? 0) >= s.scoutEveryMin * 60_000) {
      startScout(ev.type === "plateau" ? "the trials have plateaued" : `the hottest kernel is now ${ev.data!.top} (was ${ev.data!.prevTop})`);
    }
    if (s.overseer.enabled && s.overseer.on.includes(ev.type)) await startOverseer(ev).catch((e) => traceEmit("overseer", { phase: "failed", error: String(e?.message ?? e).slice(0, 300) }));
  };

  /* ---------------------------------------------------------------------------------------- */
  /* the tick: inbox, watchdog, events, finished jobs                                          */

  /** A settle skipped while the harness compacted, decided once the compaction is done. */
  let deferredSettle: { event: any; ctx: any } | undefined;
  let lastAutoRelease = 0;
  let expectations: { at: number; exp: TrialExpectations } | undefined;
  let lastAutoReleaseWhat = "";
  const tick = async () => {
    if (deferredSettle && cfg && !harnessCompacting(cfg.stateDir)) {
      const d = deferredSettle;
      deferredSettle = undefined;
      // Only if nothing started the agent meanwhile (a midway compaction's own resume, a message).
      if (d.ctx?.isIdle?.() !== false && !d.ctx?.hasPendingMessages?.()) await settled(d.event, d.ctx);
    }
    if (!cfg) return;
    // What the session is doing, for the digest's stall flags (lib/digest.ts): idle since, the longest tool call.
    const inTool = [...tools.values()].filter((t) => !t.what.startsWith("loom_try") && !t.what.startsWith("job_status")).sort((a, b) => a.startedMs - b.startedMs)[0];
    const pane = process.env.HERDR_PANE_ID ?? process.env.TMUX_PANE;
    heartbeat(cfg.stateDir, Date.now(), { ...(ctxRef?.isIdle?.() && idleAt !== undefined ? { idleSince: idleAt } : {}), ...(inTool ? { tool: { what: inTool.what, since: inTool.startedMs } } : {}), ...(pane ? { pane } : {}) });
    // The autonomous release (lib/autorelease.ts): every 30 s, only in the worker's own session process, never while
    // paused. The worker is not asked; its steps report through events.
    // The config as it is on disk now: a blessed change (autoRelease off, holdWhileTesting) applies without a reload.
    let live = cfg;
    try {
      live = loadConfig(cfg.workspace);
    } catch {
      // unreadable mid-write: this tick uses the session's
    }
    if (live.autoRelease.enabled && Date.now() - lastAutoRelease >= 30_000 && !holdsWork(cfg.stateDir) && readState(cfg.stateDir).loaded?.session?.pid === process.pid) {
      lastAutoRelease = Date.now();
      const c = live;
      void autoReleaseTick({ cfg: c, store: new JobStore(path.join(c.stateDir, "jobs")), ledger: new Ledger(c.ledgerPath) })
        .then((what) => {
          if (what !== lastAutoReleaseWhat) traceEmit("autorelease", { what });
          lastAutoReleaseWhat = what;
        })
        .catch((e) => traceEmit("autorelease", { error: String(e?.message ?? e).slice(0, 300) }));
    }
    // A pause: ask for the checkpoint once; while paused hold everything; on resume hand over the message.
    const pause = readPause(cfg.stateDir);
    if (pause?.phase === "requested") {
      writePause(cfg.stateDir, { ...pause, phase: "checkpointing" });
      send("loom-pause", PAUSE_MESSAGE(pause), "steer");
      return;
    }
    if (pause?.phase === "resuming") {
      clearPause(cfg.stateDir);
      emitEvent(cfg, "resumed", (pause.resumeMessage ?? "resumed").split("\n")[0]);
      send("loom-resume", pause.resumeMessage ?? "The run is resumed. Re-read the queue and continue from your handoff.", "followUp");
      return;
    }
    if (pause) return;
    // A runner that stopped (runnerLingerMin or reload), with trials still queued: restart local & eligible box runners.
    if (!holdsWork(cfg.stateDir)) ensureRunners(cfg, store, queued(cfg.stateDir).map((i) => i.input));
    for (const m of take(cfg.stateDir, ["now"])) send("loom-inbox", formatMessage(m), "steer");
    for (const m of take(cfg.stateDir, ["next"])) send("loom-inbox", formatMessage(m), "followUp");
    // A block on a box's halt (loom_block on halt): look once a minute; when the HALT is gone, wake the agent.
    const blocked = readBlock(cfg.stateDir);
    if (blocked?.on === "halt" && blocked.box && !haltCheckInFlight && Date.now() - lastHaltCheck >= 60_000) {
      const box = cfg.boxes.find((b) => b.name === blocked.box);
      if (box?.safeRun) {
        lastHaltCheck = Date.now();
        haltCheckInFlight = true;
        const c = cfg;
        execFile(box.sshBin, [...box.sshArgs, box.host, `test -e ${box.safeRun.locks}/HALT`], { timeout: 30_000 }, (err: any) => {
          haltCheckInFlight = false;
          // Exit 1: no HALT. A failed connection (255) or a timeout says nothing.
          if (err?.code !== 1 || !readBlock(c.stateDir)) return;
          endBlock(c.stateDir, true);
          traceEmit("supervise", { phase: "halt-cleared", box: blocked.box });
          send("loom-continue", `The HALT on ${blocked.box} is cleared. You were waiting for it to: ${blocked.text.slice(0, 600)}`, "followUp");
        });
      }
    }
    // A block on a lane with an expected artifact (lib/lanewait.ts): look every 30 s; when it lands, wake the agent.
    if (blocked?.on === "lane" && blocked.artifact && Date.now() - lastArtifactCheck >= 30_000) {
      lastArtifactCheck = Date.now();
      const where = landed(parseArtifact(blocked.artifact), Date.parse(blocked.since), places(cfg, blocked.from));
      if (where) {
        endBlock(cfg.stateDir, true);
        traceEmit("supervise", { phase: "artifact-landed", artifact: blocked.artifact, where });
        send("loom-continue", `What you were waiting for from ${blocked.from ?? "the other lane"} landed: ${where}. You were waiting for it to: ${blocked.text.slice(0, 600)}`, "followUp");
        return;
      }
    }
    // A block that has gone on too long is a real stall: raised once (routine blocks are only a quiet blocked event).
    const staleMin = cfg.supervise.blockStaleMin;
    if (blocked && blocked.on !== "approval" && staleMin > 0 && !blocked.staleReported && Date.now() - Date.parse(blocked.since) >= staleMin * 60_000) {
      writeBlock(cfg.stateDir, { ...blocked, staleReported: true });
      emitEvent(cfg, "stalled", `${formatBlock(blocked)} (over ${staleMin} min)`);
    }
    // "wake" messages ride on the agent's next wake-up while it waits on a trial or job (lib/inbox.ts wakeDue).
    const busy = ctxRef?.isIdle?.() === false || !!ctxRef?.hasPendingMessages?.();
    const waiting = !!blocked || inFlight(cfg.stateDir).length > 0 || workerJobs(store).length > 0 || trackJobsRunning(cfg).length > 0;
    for (const m of take(cfg.stateDir, ["wake"], (x) => wakeDue(x, { idle: !busy, waiting, maxHoldMin: cfg.supervise.wakeMaxHoldMin }))) send("loom-inbox", formatMessage(m), "followUp");
    // An "after" message for an agent that is idle with no item in progress has nothing left to wait for.
    if (ctxRef?.isIdle?.() && !activeItem(items(cfg.stateDir))) for (const m of take(cfg.stateDir, ["after"])) send("loom-inbox", formatMessage(m), "followUp");
    // A reload requested while the agent is idle, once the cache is cold anyway (reloadDue): now is a safe moment.
    // Never while the harness compacts: a reload replaces the session under the compaction (Neon crashed at 18:19).
    if (reloadPending(cfg.stateDir) && !harnessCompacting(cfg.stateDir) && !compactedRecently() && ctxRef?.isIdle?.() && !ctxRef?.hasPendingMessages?.() && reloadIsDue() && !dirtyRefusal() && takeReload(cfg.stateDir, undefined)) {
      // expandPromptTemplates dispatches the command; without it pi sends "/loom-reload" to the model as text (the
      // Inkling session got it 3 times on 2026-11-24 and never reloaded).
      pi.sendUserMessage("/loom-reload", { expandPromptTemplates: true });
      return;
    }
    // New queue items for an agent that finished everything: start it again.
    const open = nextOpen(items(cfg.stateDir));
    if (idleBecause === "finished" && open && ctxRef?.isIdle?.() && !ctxRef?.hasPendingMessages?.() && !backingOffUntil(cfg.stateDir, cfg.supervise.transientBackoff)) {
      idleBecause = undefined;
      send("loom-continue", `Start the next queue item: ${open.id} ${open.title}${open.detail ? `\n${open.detail}` : ""}\nCall loom_queue start first. If you need a decision from the user, call loom_ask_user.`, "followUp");
    }

    const now = Date.now();
    // Each running trial with its stage and last progress update (the runner's measuring/boxes entries), judged against
    // what a trial like it takes at that stage, with no-progress and ceiling backstops (lib/supervise.ts trialStalls).
    const st = readState(cfg.stateDir);
    const where = (trial: string) => st.measuringAll?.[trial] ?? (st.measuring?.trial === trial ? st.measuring : undefined) ?? Object.values(st.boxes ?? {}).find((b) => b.trial === trial);
    const trialRuns: TrialRun[] = running(cfg.stateDir).map((q) => {
      let startedMs = Date.parse(q.frozen.submittedAt);
      try {
        startedMs = fs.statSync(path.join(cfg.stateDir, "running", `${q.frozen.trial}.json`)).mtimeMs;
      } catch {
        // moved meanwhile
      }
      const w = where(q.frozen.trial);
      const long = q.input.focus === "long" || /(^|-)long(-|$)/.test(q.input.lever ?? "");
      return { key: q.frozen.trial, what: `trial ${q.frozen.trial} (${q.input.lever})`, startedMs, stage: w?.stage, progressAt: w?.at ? Date.parse(w.at) : undefined, long };
    });
    const sync = [...tools.values()].filter((t) => t.what.startsWith("loom_try"));
    if (!expectations || now - expectations.at > 60_000) expectations = { at: now, exp: trialExpectations(ledger.query({ kind: "variant" })) };
    for (const o of [
      // A job_status wait is a wait by design (up to jobs.maxWaitS); the job it waits on is not watched here either.
      ...overdue(now, [...tools.values()].filter((t) => !t.what.startsWith("loom_try") && !t.what.startsWith("job_status")), [], { longToolMin: cfg.supervise.longToolMin, stallFactor: cfg.supervise.stallFactor }, reported),
      ...trialStalls(now, [...trialRuns, ...sync], expectations.exp, cfg.supervise, reported),
    ]) {
      reported.add(o.key);
      emitEvent(cfg, o.type, o.text);
    }

    if (dialog && !dialog.reported && now - dialog.since >= cfg.supervise.dialogAfterS * 1000) {
      dialog.reported = true;
      emitEvent(cfg, "question", `the session is waiting on a ${dialog.kind} dialog in its pane${dialog.title ? `: "${dialog.title}"` : ""}; only someone at the pane can answer it`);
    }

    // A new lead that is now the best open candidate, or a high-value one, is announced (even in pull mode).
    const states = leadStates(cfg.stateDir);
    const fresh = [...states.keys()].filter((id) => !knownLeads.has(id));
    if (fresh.length) {
      knownLeads = new Set(states.keys());
    }
    if (fresh.length && cfg.leads.announce) {
      const ranked = rankCandidates(cfg.stateDir, ledger, cfg, readState(cfg.stateDir).champion?.label).filter((c) => !c.masked && !c.locked);
      for (const id of fresh) {
        const s = states.get(id)!;
        const top = ranked[0]?.id === id;
        if (!top && !highValue(cfg, s.lead)) continue;
        const gain = s.lead.expectedGain ? `, expected ${JSON.stringify(s.lead.expectedGain.pct)}% on ${s.lead.expectedGain.metric}` : "";
        if (highValue(cfg, s.lead)) emitEvent(cfg, "high-value-lead", `added: ${id} (${s.lead.title}${gain})`, { lead: id });
        if (!leadLocked(cfg.stateDir, ledger, cfg, s.lead)) post(cfg.stateDir, `A new lead is now ${top ? "the best open candidate" : "high-value"}: ${id}, ${s.lead.title}${gain}. loom_lead ${id} for the card; weigh it against what you are doing.`, { from: "the harness" });
      }
    }

    // Recurring research: the scouts every scoutEveryH hours (besides a plateau or a new hottest kernel).
    if (cfg.supervise.autoScout && cfg.supervise.scoutEveryH > 0 && Date.now() - (memo().lastScoutMs ?? 0) >= cfg.supervise.scoutEveryH * 3_600_000) startScout("the periodic research run");
    await maybeRank().catch((e) => traceEmit("ranker", { phase: "failed", error: String(e?.message ?? e).slice(0, 300) }));

    const evs = readEvents(cfg.stateDir, cursor);
    if (evs.length) cursor = evs.at(-1)!.index + 1;
    for (const ev of evs) await react(ev);

    for (const [name, j] of jobs) {
      const st = store.status(name);
      if (!st || st.state === "running") continue;
      jobs.delete(name);
      if (j.kind === "ranker") {
        if (st.state === "done" && j.file && fs.existsSync(j.file)) applyRanking(fs.readFileSync(j.file, "utf-8"), j.ids ?? []);
        else traceEmit("ranker", { phase: "failed", state: st.state, tail: store.tail(name, 300) });
        continue;
      }
      if (j.kind === "overseer") {
        if (st.state === "done" && j.file && fs.existsSync(j.file)) applyOverseer(fs.readFileSync(j.file, "utf-8"));
        else traceEmit("overseer", { phase: "failed", state: st.state, tail: store.tail(name, 300) });
      } else {
        const last = store.tail(name, 2000).trim().split("\n").filter(Boolean).at(-1) ?? "";
        emitEvent(cfg, "scout", st.state === "done" ? `scouts finished: ${last}` : `scouts ${st.state}: ${last}`);
      }
    }
  };

  pi.on("session_start", (e: any, ctx: any) => {
    cfg = loadConfig(ctx.cwd);
    // A new or resumed conversation starts with a cold cache: fold every standing rule into the prompt. A reload keeps
    // the conversation (and its cache): rules added since the last fold stay messages until the next compaction.
    if (e?.reason !== "reload") updateState(cfg.stateDir, (s) => {
      s.rulesFoldedAt = new Date().toISOString();
    });
    ledger = new Ledger(cfg.ledgerPath);
    store = new JobStore(path.join(cfg.stateDir, "jobs"));
    // The code this session runs: a runner on other code stops between trials and is started again on this one. Only
    // the agent's own session records it: a one-shot pi in this workspace (print mode) is not the session (one at
    // 22:32 on 2026-11-25 overwrote it, so status and runnerStale named code the agent never ran).
    if (ctx?.mode !== "print") recordLoaded(cfg.stateDir, "session");
    ctxRef = ctx;
    cursor = eventCursor(cfg.stateDir);
    knownLeads = new Set(leadStates(cfg.stateDir).keys());
    askedUser = false;
    questionOpen = false;
    progress = 0;
    lastMark = undefined;
    idleContinues = 0;
    tools.clear();
    history = [];
    callArgs.clear();
    loop = undefined;
    // A reload the harness asked for: say so, and send what would have continued the agent.
    const resume = takeResume(cfg.stateDir);
    if (resume !== undefined) {
      emitEvent(cfg, "reloaded", resume ? "reloaded the harness; the agent continues" : "reloaded the harness while idle");
      if (resume) afterBackoff("reload resume", () => send("loom-continue", resume, "followUp"));
    }
    // At startup, dry-run every benchmark's and guard's inputs: a missing one is news now, not mid-trial.
    void checkGuardInputs(cfg, defaultRunner, readState(cfg.stateDir).champion?.pkg)
      .then((checks) => {
        const bad = checks.filter((c) => c.level === "fail");
        if (bad.length) emitEvent(cfg, "inputs", bad.map((c) => `${c.name}: ${c.detail}`).join("; ").slice(0, 600));
      })
      .catch(() => undefined);
    idleAt = Date.now();
    clearInterval(timer);
    timer = setInterval(() => void tick().catch((e) => traceEmit("supervise", { error: String(e?.message ?? e).slice(0, 300) })), 3000);
    timer.unref();
  });

  pi.on("session_shutdown", () => {
    clearInterval(timer);
    clearBackoff();
  });

  // Reload batching (lib/supervise.ts reloadDue): when the agent went idle, and when the harness last compacted.
  let idleSinceMs: number | undefined;
  // Never next to a compaction: a reload replaced the session under one and Neon crashed (18:19, 2026-11-25).
  const compactedRecently = () => {
    const c = readEvents(cfg.stateDir).filter((e) => e.type === "compacted").at(-1);
    return !!c && Date.now() - Date.parse(c.ts) < 60_000;
  };
  const reloadIsDue = () => {
    const compacted = readEvents(cfg.stateDir).filter((e) => e.type === "compacted").at(-1);
    const why = reloadDue(cfg.stateDir, { idleSinceMs, compactedAtMs: compacted ? Date.parse(compacted.ts) : undefined, nowMs: Date.now(), cacheTtlMin: cfg.compaction.cacheTtlMin, maxDelayMin: cfg.supervise.reloadMaxDelayMin });
    if (why) traceEmit("supervise", { phase: "reload", why });
    return !!why;
  };

  // The user typing in the session answers an open question.
  pi.on("input", (e: any) => {
    if (e?.source !== "extension") questionOpen = false;
    return undefined;
  });

  pi.on("agent_start", () => {
    // Whatever woke the agent (an answer, mail, a job's end, a cleared halt) ends a block (loom_block).
    if (cfg) endBlock(cfg.stateDir);
    askedUser = false;
    idleBecause = undefined;
    idleSinceMs = undefined;
    idleAt = undefined;
  });

  // Standing rules belong to every run, in a restarted session too: in the system prompt, same text every run, so the
  // prompt cache only breaks when a rule is added.
  // The kernel-optimization prompt and the standing rules, as prompt sections (lib/prompt.ts): pi patches only the
  // sections that changed, so the cached prefix survives a new rule.
  pi.on("before_agent_start", (e: any) => {
    if (!cfg || !e?.systemPromptOptions) return undefined;
    const prompt = cfg.prompt.enabled ? loadPrompt(cfg.prompt.file ?? DEFAULT_PROMPT, { agentName: cfg.agent.name ?? "Neon" }) : undefined;
    // A rule reaches the agent as a message when it is added (loom-pi tell --rule); the prompt takes it only at the
    // next compaction or new conversation, when the cache is rebuilt anyway (a system-prompt change costs the whole
    // conversation's cache on main-model).
    const compacted = readEvents(cfg.stateDir).filter((x) => x.type === "compacted").at(-1)?.ts;
    const folded = [readState(cfg.stateDir).rulesFoldedAt, compacted].filter((x): x is string => !!x).sort().at(-1);
    const floors = floorsFrom(readCalibration(cfg.stateDir, deviceKey(sdkVersion(cfg.venv))), cfg);
    applyPrompt(e.systemPromptOptions, prompt, standingRules(cfg.stateDir, folded), limitsSection(cfg, floors));
    return undefined;
  });

  pi.on("ui_prompt_start", (e: any) => {
    dialog = { kind: String(e?.kind ?? "prompt"), title: e?.title, since: Date.now() };
  });
  pi.on("ui_prompt_end", () => {
    dialog = undefined;
  });

  pi.on("tool_execution_start", (e: any) => {
    const arg = e.args?.command ?? e.args?.lever ?? e.args?.path ?? "";
    tools.set(e.toolCallId, { key: e.toolCallId, what: `${e.toolName}${arg ? ` ${String(arg).slice(0, 120)}` : ""}`, startedMs: Date.now() });
    callArgs.set(e.toolCallId, e.args);
  });

  pi.on("tool_execution_end", (e: any) => {
    tools.delete(e.toolCallId);
    if (PROGRESS_TOOLS.has(e.toolName)) progress++;
    const args = callArgs.get(e.toolCallId);
    callArgs.delete(e.toolCallId);
    if (cfg?.supervise.stuck.enabled) checkStuck(stuckCall(e.toolName, args, { isError: !!e.isError, result: e.result, progress: PROGRESS_TOOLS.has(e.toolName), ts: Date.now(), wrappers: cfg.boxes.map((b) => b.name) }));
  });

  // A loop (lib/stuck.ts): one steer naming it; if it goes on after that, stalled (once). A call that breaks it resets.
  const checkStuck = (c: StuckCall) => {
    history = [...history.slice(-29), c];
    const l = detectLoop(history, c.ts, cfg.supervise.stuck);
    if (!l) {
      loop = undefined;
      return;
    }
    if (loop?.key !== l.key) {
      loop = { key: l.key, count: l.count };
      traceEmit("supervise", { phase: "stuck", kind: l.kind, count: l.count });
      send("loom-stuck", l.text, "steer");
      return;
    }
    if (l.count > loop.count && !loop.stalled) {
      loop.stalled = true;
      emitEvent(cfg, "stalled", `${l.text.split(".")[0]}; it went on after the harness named the loop`);
    }
  };

  // agent_end is not the end: pi may still retry, compact and retry, or run queued follow-ups. Remember how the run
  // ended, and decide once it has settled.
  let lastEnd: { text: string; stopReason?: string; errorMessage?: string } = { text: "" };
  pi.on("agent_end", (event: any, ctx: any) => {
    ctxRef = ctx ?? ctxRef;
    const msgs: any[] = Array.isArray(event?.messages) ? event.messages : [];
    const last = [...msgs].reverse().find((m) => m?.role === "assistant");
    lastEnd = {
      text: (Array.isArray(last?.content) ? last.content : []).filter((b: any) => b?.type === "text").map((b: any) => b.text).join("\n"),
      stopReason: last?.stopReason,
      errorMessage: last?.errorMessage,
    };
  });

  const settled = async (event: any, ctx: any) => {
    if (!cfg) return;
    // This run's end decides what comes next: a nudge still waiting out a backoff is superseded.
    clearBackoff();
    ctxRef = ctx ?? ctxRef;
    idleSinceMs = Date.now();
    idleAt ??= Date.now();
    // Pausing: the checkpoint turn has ended; compact (the cache is warm, the summary comes from the ledger) and hold.
    const pause = holdsWork(cfg.stateDir);
    if (pause?.phase === "checkpointing") {
      const done = () => {
        const now = new Date().toISOString();
        writePause(cfg.stateDir, { ...pause, phase: "paused", pausedAt: now });
        updateState(cfg.stateDir, (s) => {
          if (s.budget && !s.budget.pausedAt) s.budget.pausedAt = now;
        });
        emitEvent(cfg, "paused", `paused${pause.reason ? ` (${pause.reason})` : ""}; resume with loom-pi resume`);
      };
      if (cfg.compaction.enabled && ctx?.compact) ctx.compact({ onComplete: done, onError: done });
      else done();
      return;
    }
    if (pause) return;
    // A run the harness's own compaction aborted is resumed by the compaction; it is not the agent or the user stopping.
    if (harnessCompacting(cfg.stateDir)) {
      // Decided once the compaction is done (the tick): a compaction before a wait resumes nothing by itself, and the
      // agent sat idle 45 min while t44's guards ran instead of being kept fed.
      deferredSettle = { event, ctx };
      traceEmit("supervise", { phase: "settled", decision: "deferred", why: "the harness is compacting; decided when it is done" });
      return;
    }
    const lastText = lastEnd.text;
    const last = { stopReason: event?.aborted ? "aborted" : lastEnd.stopReason, errorMessage: lastEnd.errorMessage };
    const queue = items(cfg.stateDir);
    // "after" messages wait for the item in progress; with none, now is their moment.
    if (!activeItem(queue) && !ctx?.hasPendingMessages?.()) {
      const after = take(cfg.stateDir, ["after"]);
      if (after.length) {
        for (const m of after) send("loom-inbox", formatMessage(m), "followUp");
        return;
      }
    }
    const m = mark();
    if (!holdsWork(cfg.stateDir)) ensureRunners(cfg, store, queued(cfg.stateDir).map((i) => i.input));
    let d = decideEnd({
      askedUser,
      // A block (loom_block) holds the nudges like an open question.
      questionOpen: questionOpen || !!readBlock(cfg.stateDir),
      stopReason: last?.stopReason,
      errorMessage: last?.errorMessage,
      lastText,
      pending: !!ctx?.hasPendingMessages?.(),
      inFlight: inFlight(cfg.stateDir).length,
      // The agent's own jobs: the harness's runners and the supervisor's jobs are not something it waits on.
      // A main's tracks' jobs (lib/tracks.ts) wake it too: it is waiting on them.
      jobsRunning: [...store.list().filter((j) => j.state === "running" && !j.name.startsWith("loom-trials") && !j.name.startsWith("supervise-")).map((j) => j.name), ...trackJobsRunning(cfg)],
      queue,
      progressMark: m,
      lastMark,
      idleContinues,
      autoContinue: cfg.supervise.autoContinue,
      maxIdleContinues: cfg.supervise.maxIdleContinues,
      emptyAnnounced: memo().emptyVersion === queueVersion(cfg.stateDir),
      // Only where trials run (a perf command): lanes without loom_try got 298 nudges to submit one in the week of
      // 2026-11-29, each answered with "no candidate to submit" (/tmp/costan/perf-review.md item 7).
      keepFed: cfg.supervise.keepFed && !!cfg.commands.perf,
      retryTransient: cfg.supervise.retryTransient,
      profileHint: cfg.supervise.profileFirst ? profileHint(readState(cfg.stateDir)) : undefined,
      transientStops: readTransient(cfg.stateDir, Date.now(), transientWindowMs(cfg.supervise.transientBackoff)).stops,
      transientGaveUp: readTransient(cfg.stateDir, Date.now(), transientWindowMs(cfg.supervise.transientBackoff)).gaveUp,
      transientCompact: cfg.supervise.transientCompact,
      transientNewSession: cfg.supervise.transientNewSession,
      queuedTrials: queued(cfg.stateDir).length,
      machines: cfg.supervise.keepFedMachines ? runnerJobs(cfg).length : undefined,
      inFlightTrials: inFlight(cfg.stateDir).map((i) => i.frozen.trial),
      fedMark,
    });
    d = neverPark(d, queue, lastText, m);
    traceEmit("supervise", { phase: "settled", decision: d.kind, why: (d as any).why ?? (d as any).type ?? (d as any).item });
    // A requested reload happens at the end of a run, before anything would start the agent again, when it is due.
    // A dirty harness checkout keeps the request pending (and the run going) instead of a reload that would be refused.
    // Not on a provider error while backing off: the reload's resume would re-prompt the provider at once.
    const erroring = !!cfg.supervise.transientBackoff?.enabled && last?.stopReason === "error";
    if (!erroring && reloadPending(cfg.stateDir) && !harnessCompacting(cfg.stateDir) && !compactedRecently() && reloadIsDue() && !dirtyRefusal() && takeReload(cfg.stateDir, d.kind === "continue" ? d.message : undefined)) {
      if (d.kind === "event") emitEvent(cfg, d.type, d.text);
      // expandPromptTemplates dispatches the command; without it pi sends "/loom-reload" to the model as text (the
      // Inkling session got it 3 times on 2026-11-24 and never reloaded).
      pi.sendUserMessage("/loom-reload", { expandPromptTemplates: true });
      return;
    }
    // A run that ended normally clears the transient-error history.
    if (last?.stopReason !== "error") {
      writeTransient(cfg.stateDir, undefined);
    }
    // The transient-error ladder (lib/supervise.ts transientRung): retry, retry small, compact, new session.
    const backoff = cfg.supervise.transientBackoff;
    const ladder = readTransient(cfg.stateDir, Date.now(), transientWindowMs(backoff));
    // supervise.transientBackoff: each rung waits (jittered, 5-10 min by default) instead of re-prompting at once.
    const retryAt = backoff?.enabled && last?.stopReason === "error" ? Date.now() + backoffMs(ladder.stops.length + 1, backoff) : undefined;
    const stepUp = (gaveUp = false) => writeTransient(cfg.stateDir, { stops: [...ladder.stops, Date.now()], gaveUp, ...(retryAt ? { retryAtMs: retryAt } : {}) });
    if (d.kind === "continue" && d.item === TRANSIENT_RETRY) {
      stepUp();
      traceEmit("supervise", { phase: "transient-retry", error: String(last?.errorMessage ?? "").slice(0, 200), rung: ladder.stops.length + 1, ...(retryAt ? { at: new Date(retryAt).toISOString() } : {}) });
      afterBackoff("transient-retry", () => send("loom-continue", d.message, "followUp"), retryAt);
      return;
    }
    if (d.kind === "escalate" && d.step === "compact") {
      stepUp();
      traceEmit("supervise", { phase: "transient-compact", why: d.text.slice(0, 300), ...(retryAt ? { at: new Date(retryAt).toISOString() } : {}) });
      afterBackoff("transient-compact", () => {
        requestHarnessSummary(cfg.stateDir);
        const resume = () => send("loom-continue", TRANSIENT_RESUME, "followUp");
        const c = ctxRef ?? ctx;
        c?.compact ? c.compact({ onComplete: resume, onError: resume }) : resume();
      }, retryAt);
      return;
    }
    if (d.kind === "escalate" && d.step === "new-session") {
      stepUp(true);
      traceEmit("supervise", { phase: "transient-new-session", why: d.text.slice(0, 300), ...(retryAt ? { at: new Date(retryAt).toISOString() } : {}) });
      emitEvent(cfg, "stalled", d.text);
      // A new session needs a command context: dispatch the harness's own command (as /loom-reload is).
      afterBackoff("transient-new-session", () => pi.sendUserMessage("/loom-fresh-session", { expandPromptTemplates: true }), retryAt);
      return;
    }
    if (d.kind === "event" && d.type === "stalled" && last?.stopReason === "error") stepUp(true);
    if (d.kind === "continue" && d.item === NEVER_PARK) {
      pullMark = m;
      afterBackoff("never-park", () => send("loom-continue", d.message, "followUp"));
      return;
    }
    if (d.kind === "continue" && d.item === KEEP_FED) {
      fedMark = m;
      afterBackoff("keep-fed", () => send("loom-continue", d.message, "followUp"));
      return;
    }
    if (d.kind === "continue") {
      idleContinues = lastMark === m ? idleContinues + 1 : 0;
      lastMark = m;
      afterBackoff("continue", () => send("loom-continue", d.message, "followUp"));
      return;
    }
    lastMark = undefined;
    idleContinues = 0;
    const finished = (d.kind === "event" && (d.type === "idle" || d.type === "queue-empty")) || (d.kind === "none" && (d.why === "queue-empty already raised" || d.why.startsWith("done when met")));
    idleBecause = finished ? "finished" : "waiting";
    if (d.kind === "event") {
      if (d.type === "queue-empty") setMemo({ emptyVersion: queueVersion(cfg.stateDir) });
      emitEvent(cfg, d.type, d.text);
    }
  };
  pi.on("agent_settled", settled);

  /**
   * Never park (lib/neverpark.ts): an end that would leave the lane idle with nothing queued, running or awaited takes
   * the next goal (backlog, hot spot, re-measure) instead; only with none is idle raised. A lane whose "Done when"
   * (supervise.doneWhen) is met says DONE: and raises queue-empty with its summary instead of looping.
   */
  const neverPark = (d: ReturnType<typeof decideEnd>, queue: ReturnType<typeof items>, lastText: string, m: string): ReturnType<typeof decideEnd> => {
    const parked = (d.kind === "event" && (d.type === "idle" || d.type === "queue-empty")) || (d.kind === "none" && d.why === "queue-empty already raised");
    if (!parked || activeItem(queue) || nextOpen(queue)) return d;
    const version = queueVersion(cfg.stateDir);
    const done = cfg.supervise.doneWhen ? doneLine(lastText) : undefined;
    if (done !== undefined) {
      if (memo().doneVersion === version) return { kind: "none", why: "done when met (already raised)" };
      setMemo({ doneVersion: version, emptyVersion: version });
      return { kind: "event", type: "queue-empty", text: `done when met (${cfg.supervise.doneWhen}): ${done}` };
    }
    if (!cfg.supervise.neverPark.enabled || memo().doneVersion === version) return d;
    if (pullMark === m) return d.kind === "event" ? { ...d, text: `the harness's last goal changed nothing; ${d.text}` } : d;
    const pulled = memo().parkPulled ?? [];
    const g = nextGoal(cfg, ledger, { names: laneNames(cfg), pulled });
    if (!g) return d;
    if (g.source !== "backlog") setMemo({ parkPulled: [...pulled, g.key].slice(-200) });
    traceEmit("supervise", { phase: "never-park", source: g.source, key: g.key });
    return { kind: "continue", message: g.message, item: NEVER_PARK };
  };

  pi.registerCommand("loom-fresh-session", {
    description: "Start a new session oriented from the harness state (the last rung of the transient-error ladder)",
    handler: async (_args: string, ctx: any) => {
      const parent = ctx?.sessionManager?.getSessionFile?.();
      await ctx.newSession({
        ...(parent ? { parentSession: parent } : {}),
        withSession: async (c: any) => {
          await c.sendMessage({ customType: "loom-orient", content: TRANSIENT_ORIENT, display: true }, { triggerTurn: true });
        },
      });
    },
  });

  pi.registerCommand("loom-reload", {
    description: "Reload the harness (extensions, skills, config) now; loom-pi reload requests it from outside",
    handler: async (_args: string, ctx: any) => {
      // Never load uncommitted harness code into the live session (a reload would run half-finished edits).
      const why = dirtyRefusal();
      if (why) {
        traceEmit("supervise", { phase: "reload", refused: why.slice(0, 300) });
        ctx?.ui?.notify?.(`reload refused: ${why}`, "warning");
        return;
      }
      await ctx.reload();
      return;
    },
  });

  /* ---------------------------------------------------------------------------------------- */
  /* tools                                                                                     */

  pi.registerTool({
    name: "loom_queue",
    label: "Loom queue",
    description:
      "The user's work queue, in order. list: show it. start: begin the next open item (or the one named by id); one item at a time. done: finish the item in progress with a one-line result (commit, numbers). stop: give it up with the reason. Only the user adds, reorders or reopens items; park your own ideas instead. Messages the user queued for after the current item arrive with done or stop.",
    parameters: Type.Object({
      action: StringEnum(["list", "start", "done", "stop"] as const),
      id: Type.Optional(Type.String({ description: "Item id, e.g. q3 (start: default the next open item; done/stop: default the item in progress)" })),
      note: Type.Optional(Type.String({ description: "done: the result in one line; stop: the reason" })),
      all: Type.Optional(Type.Boolean({ description: "list: include closed/stopped history (default false: open/active only)" })),
    }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      const c = cfg ?? loadConfig(ctx?.cwd ?? process.cwd());
      const dir = c.stateDir;
      const list = () => formatQueue(items(dir), { detail: true, all: Boolean(p?.all) }).join("\n") || "the queue is empty";
      if (p.action === "list") return text(list());
      if (p.action === "start") {
        const it = startItem(dir, p.id);
        return text(`started ${it.id}: ${it.title}${itemText(it) ? `\n${itemText(it)}` : ""}`);
      }
      const id = p.id ?? activeItem(items(dir))?.id;
      if (!id) throw new Error("no item in progress; name one with id");
      const it = finishItem(dir, id, p.action, String(p.note ?? ""));
      const after = take(dir, ["after"]).map(formatMessage);
      return text([`${it.id} ${it.status}`, list(), ...(after.length ? ["", ...after] : [])].join("\n"));
    },
  });

  pi.registerTool({
    name: "loom_block",
    label: "Blocked",
    description:
      "Say you cannot go on and what you wait for, instead of writing it in a note and idling: on approval (a decision from the user or overseer: it is raised like loom_ask_user), halt (a HALT on a box: you are woken when it is cleared), lane (another lane or main must deliver something: its next message wakes you, and so does the artifact you name landing), or other. The supervisor stops nudging you; anything that wakes you ends the block. Do independent work if there is any, then end your turn.",
    parameters: Type.Object({
      on: StringEnum(["approval", "halt", "lane", "other"] as const),
      text: Type.String({ description: "What you wait for and what you will do once it arrives; for approval, the options and your recommendation" }),
      box: Type.Optional(Type.String({ description: "on halt: the box whose HALT you wait on" })),
      from: Type.Optional(Type.String({ description: "on lane: the lane or main you wait on" })),
      artifact: Type.Optional(Type.String({ description: "on lane: what you wait for, so you are woken when it lands: job:NAME (a job of that lane), commit:SHA, or file:PATH-OR-GLOB (a result file, relative to that lane's workspace or absolute)" })),
    }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      const c = cfg ?? loadConfig(ctx?.cwd ?? process.cwd());
      if (p.on === "halt" && !c.boxes.find((b) => b.name === p.box && b.safeRun)) return text(`on halt needs box: one of ${c.boxes.filter((b) => b.safeRun).map((b) => b.name).join(", ") || "(no box with a safeRun runner)"}`);
      // Once per block: a re-block after a wake-up with nothing done in between is the same block (lib/block.ts).
      const artifact = p.on === "lane" && p.artifact ? formatArtifact(parseArtifact(String(p.artifact))) : undefined;
      const { fresh } = recordBlock(c.stateDir, { on: p.on, text: String(p.text), box: p.box, from: p.from, artifact }, cfg ? mark() : "");
      if (p.on === "approval") {
        askedUser = true;
        questionOpen = true;
        if (fresh) emitEvent(c, "question", String(p.text));
      } else if (fresh) emitEvent(c, "blocked", `blocked on ${p.on}${p.box ? ` (${p.box})` : ""}${p.from ? ` (${p.from})` : ""}: ${String(p.text).slice(0, 300)}`);
      const wake = p.on === "halt" ? `when the HALT on ${p.box} is cleared` : p.on === "lane" ? `when ${p.from ?? "that lane"} sends a message${artifact ? ` or ${artifact} lands` : ""}` : "when the answer arrives";
      const meanwhile = p.on === "approval" ? "" : whileYouWait(c, fresh);
      // A backlog item the harness queued is not the agent's progress: the next re-block is still this block.
      const now = readBlock(c.stateDir);
      if (cfg && now && now.mark !== mark()) writeBlock(c.stateDir, { ...now, mark: mark() });
      return text(`Recorded. You will be woken ${wake}; nothing will nudge you meanwhile. ${meanwhile}Do independent work if there is any, then end your turn.`);
    },
  });

  /**
   * Never park while blocked (lib/neverpark.ts): an open queue item, else (once per block) the next backlog item taken
   * into the queue, as a suggestion for the wait.
   */
  const whileYouWait = (c: LoomConfig, fresh: boolean): string => {
    const open = nextOpen(items(c.stateDir));
    if (open) return `While you wait: ${open.id} ${open.title} is open in your queue (loom_queue start ${open.id}), if it does not depend on what you wait for. `;
    if (!fresh || !c.supervise.neverPark.enabled || !c.supervise.neverPark.backlog) return "";
    const it = takeBacklog(c, laneNames(c));
    return it ? `While you wait: the next backlog item is now in your queue as ${it.id}: ${it.title} (loom_queue start ${it.id}), if it does not depend on what you wait for. ` : "";
  };

  pi.registerTool({
    name: "loom_ask_user",
    label: "Ask the user",
    description:
      "Ask the user for a decision you cannot make yourself (scope, approvals, which of two valid directions). The user is often away: the question wakes them, and the answer arrives later as a message. Meanwhile continue with work that does not depend on it, or end your turn. Do not use it for things you can find out yourself.",
    parameters: Type.Object({ question: Type.String({ description: "The question, with the options and your recommendation" }) }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      const c = cfg ?? loadConfig(ctx?.cwd ?? process.cwd());
      askedUser = true;
      questionOpen = true;
      emitEvent(c, "question", String(p.question));
      return text("Asked. The answer will arrive as a message from the user. Continue with work that does not depend on it, or end your turn; the queue will not be auto-continued until then.");
    },
  });
}
