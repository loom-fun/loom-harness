/**
 * The event-driven orchestrator (docs/redesign-2026-11-25.md F2): instead of a long-lived session that is woken by
 * timers and messages (and re-reads its whole context each time the cache has expired), a small loop wakes only on the
 * events that need judgement, plus an audit timer. Each wake-up is one fresh `claude -p` call:
 *
 * - a fixed prefix appended to the system prompt (the charter below, the workspace's ORCHESTRATOR.md playbook and
 *   AGENTS.md; kept in .loom-distro/orchestrator-prefix.md), byte-identical while its sources are unchanged, so it stays in
 *   the 1-hour prompt cache across wake-ups;
 * - then, on stdin, a compact state summary (loom-pi status), the unhandled events and the user's recorded decisions.
 *
 * It acts only through loom-pi (tell, queue, status, events, approve/decline, release dev); every other tool is denied.
 * Approve and decline by the orchestrator need a recorded user decision (lib/approval.ts). It never releases to main.
 * Each wake-up appends one paragraph to .loom-distro/orchestrator.log. The user's decisions arrive through
 * `loom-pi decide "..."` (decisions.jsonl and a decision event), never by waking a long session.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT, type LoomConfig } from "./config.ts";
import { type LoomEvent, emitEvent, eventCursor, formatEvent, readEvents } from "./events.ts";
import { type Runner, tailText } from "./exec.ts";
import { holdsWork } from "./pause.ts";
import { readWorkspaceMemory } from "./workspacemem.ts";

export interface Decision {
  id: string;
  ts: string;
  text: string;
}

interface OrchState {
  /** Index of the first event not yet handled. */
  cursor?: number;
  /** Decisions already shown to a wake-up. */
  decisionsSeen?: number;
  lastAuditAt?: string;
  /** Times of recent wake-ups (the last hour's count is capped). */
  wakeups?: string[];
}

const stateFile = (cfg: LoomConfig) => path.join(cfg.stateDir, "orchestrator.json");
const logFile = (cfg: LoomConfig) => path.join(cfg.stateDir, "orchestrator.log");
const decisionsFile = (stateDir: string) => path.join(stateDir, "decisions.jsonl");

function readOrch(cfg: LoomConfig): OrchState {
  try {
    return JSON.parse(fs.readFileSync(stateFile(cfg), "utf-8"));
  } catch {
    return {};
  }
}
function writeOrch(cfg: LoomConfig, s: OrchState): void {
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.writeFileSync(`${stateFile(cfg)}.tmp`, JSON.stringify(s));
  fs.renameSync(`${stateFile(cfg)}.tmp`, stateFile(cfg));
}

/** Record the user's decision (loom-pi decide) and wake the orchestrator with a decision event. */
export function recordDecision(cfg: Pick<LoomConfig, "stateDir" | "supervise">, text: string, now = new Date()): Decision {
  if (!text.trim()) throw new Error("empty decision");
  const d: Decision = { id: `d${now.getTime().toString(36)}`, ts: now.toISOString(), text: text.trim() };
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.appendFileSync(decisionsFile(cfg.stateDir), JSON.stringify(d) + "\n");
  emitEvent(cfg, "decision", `the user decided: ${d.text}`.slice(0, 2000), { id: d.id });
  return d;
}

export function readDecisions(stateDir: string): Decision[] {
  try {
    return fs.readFileSync(decisionsFile(stateDir), "utf-8").split("\n").filter(Boolean).flatMap((l) => {
      try {
        return [JSON.parse(l) as Decision];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

const CHARTER = `You are the orchestrator of an optimization run, woken by events. You do not write code and you do not run
experiments. You read the state below, decide whether anything needs doing, and act only through loom-pi:
- loom-pi tell [--now] TEXT, only with a relevant purpose: a user decision, a necessary recovery, or a decision the
  worker needs for its current task. Never activity nudges or tooling chores.
- loom-pi queue ... to keep the user's work queue in order. Never invent goals, with one exception: a research proposal
  event (from a research round) whose gain is at least AUTO_GOAL% may be added as a goal by running the loom-pi queue add
  command it carries, once, unless a queue item already covers it.
- loom-pi approve|decline TRIAL --by orchestrator, only when a recorded user decision below names that trial.
- loom-pi release dev, only when the champion passed loom_finish and the user's decisions allow it. Never main.
- loom-pi status and loom-pi events to look closer.
Doing nothing is often right. Gates, configuration, protected files and reloads are the user's: say so instead.
End with exactly one paragraph (at most 6 sentences) saying what you saw, what you did and why; it is the log.`;

/** The fixed prefix: rewritten only when it changes, so its prompt cache survives from one wake-up to the next. */
export function writePrefix(cfg: LoomConfig): string {
  const read = (p: string) => {
    try {
      return fs.readFileSync(path.resolve(cfg.workspace, p), "utf-8");
    } catch {
      return "";
    }
  };
  const playbook = read(cfg.orchestrator.playbook);
  const agents = read("AGENTS.md");
  const memory = readWorkspaceMemory(cfg.workspace);
  const text = [CHARTER.replace("AUTO_GOAL", String(cfg.researchRounds.autoGoalPct)), playbook && `# Playbook (${cfg.orchestrator.playbook})\n\n${playbook}`, agents && `# The worker's standing rules (AGENTS.md)\n\n${agents}`, memory].filter(Boolean).join("\n\n");
  const file = path.join(cfg.stateDir, "orchestrator-prefix.md");
  let cur: string | undefined;
  try {
    cur = fs.readFileSync(file, "utf-8");
  } catch {
    // first wake-up
  }
  if (cur !== text) {
    fs.mkdirSync(cfg.stateDir, { recursive: true });
    fs.writeFileSync(file, text);
  }
  return file;
}

/** The command of one wake-up: `pi` when model is `provider/id` (guarded by orchestrator-guard.ts), else `claude -p`. */
export function wakeCommand(cfg: LoomConfig, prefixFile: string): { cmd: string; args: string[]; env: Record<string, string> } {
  const o = cfg.orchestrator;
  if (!o.model) throw new Error("set piModel (or orchestrator.model) in loom-distro.json");
  const binPath = `${path.join(HARNESS_ROOT, "bin")}:${process.env.PATH ?? ""}`;
  if (o.model.includes("/")) {
    const args = [
      "--print",
      "--no-session",
      "-ne",
      "-nc",
      "-ns",
      "--no-mcp",
      "-e",
      path.join(HARNESS_ROOT, "extensions", "orchestrator-guard.ts"),
      "--model",
      o.model,
    ];
    if (o.effort) args.push("--thinking", o.effort);
    args.push("--tools", "read,grep,find,ls,bash", "--append-system-prompt", prefixFile, "Handle this wake-up.");
    return { cmd: "pi", args, env: { PI_SUBAGENT_DEPTH: "1", PATH: binPath } };
  }
  const allowed = ["Read", "Grep", "Glob", ...["tell", "queue", "status", "events", "approve", "decline", "release dev"].map((c) => `Bash(loom-pi ${c}:*)`)];
  const args = ["-p", "--model", o.model];
  if (o.effort) args.push("--effort", o.effort);
  // The same prefix bytes every time, and the per-machine sections (git status, cwd) moved out of the system prompt:
  // otherwise they change between wake-ups and the cached prefix is lost.
  args.push("--no-session-persistence", "--output-format", "text", "--tools", "Bash,Read,Grep,Glob", "--allowedTools", allowed.join(","), "--disallowedTools", "Bash(loom-pi release main:*)", "--permission-prompts", "none", "--exclude-dynamic-system-prompt-sections", "--append-system-prompt", fs.readFileSync(prefixFile, "utf-8"));
  return { cmd: "claude", args, env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h", PATH: binPath } };
}

/** What would wake the orchestrator now: new events of the configured types, new decisions, or a due audit. */
export function pending(cfg: LoomConfig, now: Date): { events: Array<LoomEvent & { index: number }>; decisions: Decision[]; audit: boolean; cursor: number } {
  const st = readOrch(cfg);
  const cursor = st.cursor ?? eventCursor(cfg.stateDir);
  const events = readEvents(cfg.stateDir, cursor).filter((e) => cfg.orchestrator.events.includes(e.type));
  const decisions = readDecisions(cfg.stateDir).slice(st.decisionsSeen ?? 0);
  const last = st.lastAuditAt ? Date.parse(st.lastAuditAt) : undefined;
  const audit = cfg.orchestrator.auditEveryH > 0 && (last === undefined ? st.cursor !== undefined : now.getTime() - last >= cfg.orchestrator.auditEveryH * 3_600_000);
  return { events, decisions, audit, cursor };
}

export interface WakeResult {
  ran: boolean;
  why: string;
  log?: string;
}

/** One wake-up, if anything is pending and the hourly cap allows it. */
export async function wakeOnce(d: { cfg: LoomConfig; run: Runner; status: () => string; now?: () => Date }): Promise<WakeResult> {
  const { cfg } = d;
  const now = (d.now ?? (() => new Date()))();
  if (!cfg.orchestrator.enabled) return { ran: false, why: "the orchestrator is off (orchestrator.enabled)" };
  if (holdsWork(cfg.stateDir)) return { ran: false, why: "the run is paused" };
  const st = readOrch(cfg);
  if (st.cursor === undefined) {
    // The first start handles nothing from before it: it starts at the current end of the event log.
    writeOrch(cfg, { ...st, cursor: eventCursor(cfg.stateDir), decisionsSeen: readDecisions(cfg.stateDir).length, lastAuditAt: now.toISOString() });
    return { ran: false, why: "started: watching events from now on" };
  }
  const p = pending(cfg, now);
  if (!p.events.length && !p.decisions.length && !p.audit) return { ran: false, why: "nothing to do" };
  const recent = (st.wakeups ?? []).filter((t) => now.getTime() - Date.parse(t) < 3_600_000);
  if (recent.length >= cfg.orchestrator.maxWakeupsPerHour) return { ran: false, why: `rate limit: ${recent.length} wake-ups in the last hour` };
  const brief = [
    `Wake-up at ${now.toISOString()}${p.audit ? " (scheduled audit)" : ""}.`,
    "## State (loom-pi status)",
    tailText(d.status(), 6000),
    "## Events since the last wake-up",
    p.events.length ? p.events.map((e) => formatEvent(e).slice(0, 600)).join("\n") : "none",
    "## The user's decisions (recorded with loom-pi decide)",
    [...readDecisions(cfg.stateDir).slice(-10)].map((x) => `${x.id} ${x.ts.slice(0, 16)}: ${x.text}${p.decisions.some((n) => n.id === x.id) ? " (new)" : ""}`).join("\n") || "none",
  ].join("\n\n");
  const spec = wakeCommand(cfg, writePrefix(cfg));
  const r = await d.run(spec.cmd, spec.args, { input: brief, cwd: cfg.workspace, env: spec.env, timeoutMs: cfg.orchestrator.timeoutS * 1000 });
  const ok = r.code === 0 && !r.timedOut && r.stdout.trim().length > 0;
  const paragraph = ok ? (r.stdout.trim().split(/\n\s*\n/).at(-1) ?? "").replace(/\s+/g, " ").slice(0, 1200) : `failed (${r.timedOut ? "timed out" : `exit ${r.code}`}): ${tailText(r.stderr || r.stdout, 300).replace(/\s+/g, " ")}`;
  fs.appendFileSync(logFile(cfg), `${now.toISOString()} [${p.events.map((e) => `#${e.index} ${e.type}`).join(", ") || "-"}${p.decisions.length ? `; ${p.decisions.length} decision(s)` : ""}${p.audit ? "; audit" : ""}] ${paragraph}\n`);
  writeOrch(cfg, {
    ...st,
    wakeups: [...recent, now.toISOString()],
    // A failed wake-up keeps its events for the next one.
    ...(ok ? { cursor: eventCursor(cfg.stateDir), decisionsSeen: readDecisions(cfg.stateDir).length, ...(p.audit ? { lastAuditAt: now.toISOString() } : {}) } : {}),
  });
  return { ran: true, why: ok ? "handled" : "failed", log: paragraph };
}

/** The loop of scripts/orchestrate.mjs: a wake-up whenever something is pending, sleeping on the event log meanwhile. */
export async function orchestrateLoop(d: { cfg: LoomConfig; run: Runner; status: () => string; sleep?: (ms: number) => Promise<void>; log?: (s: string) => void }): Promise<void> {
  const sleep = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (;;) {
    const r = await wakeOnce(d);
    if (r.ran || !/^nothing|^started/.test(r.why)) d.log?.(`${new Date().toISOString()} ${r.why}${r.log ? `: ${r.log}` : ""}`);
    await sleep(r.why.startsWith("rate limit") || r.why === "failed" ? 300_000 : 15_000);
  }
}
