/**
 * Companions: other models the agent can call on, defined by the user.
 *
 * Why this exists (from the Inkling-2 session): the agent called `claude -p --model opus --effort xhigh`
 * 21 times. Twelve calls failed, eleven of them because the agent's own bash timeout (180-420 s) killed a
 * call that needs 3-8 minutes, so more time went into failed calls (46 min) than successful ones (31 min),
 * and every failed answer was thrown away. After the timeouts the agent lowered the effort and added "be
 * concise (<= 70 lines)": quality traded away to fit a latency limit it set itself. The briefs it typed
 * (76 KB over 21 calls) were mostly measured baselines, kernel breakdowns and constraints, which the harness
 * already holds.
 *
 * So: companions are named in config (model, effort, role, read-only tools, timeout), run in the background
 * with no agent-visible timeout, save every answer to disk, attach the harness's own state packet instead of
 * retyped numbers, and let the companion read files itself instead of having them pasted. The agent says who
 * to ask and the question; it cannot change the model, effort or timeout.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { buildSummary } from "./compaction.ts";
import type { LoomConfig } from "./config.ts";
import { resolveInside } from "./edit-tools.ts";
import { type Runner, tailText } from "./exec.ts";
import type { Ledger } from "./ledger.ts";
import { readState, budgetLeftMin } from "./state.ts";
import { findSymbol, indexPython, sliceWithNumbers } from "./symbols.ts";
import { redact } from "./trace.ts";
import { OVERSEER_ROLE } from "./overseer.ts";
import { RANKER_ROLE } from "./ranker.ts";
import { PLANNER_ROLE } from "./research.ts";
import { standingRules } from "./inbox.ts";
import { formatQueue, items } from "./workqueue.ts";
import { readWorkspaceMemory } from "./workspacemem.ts";

export type Kind = "claude" | "pi" | "command";

export interface Companion {
  name: string;
  kind: Kind;
  model: string;
  /** claude: low..max. pi: --thinking level. Set by the user; the agent cannot change it. */
  effort?: string;
  role?: string;
  /** Read-only tools the companion may use in the workspace. claude: Read,Grep,Glob. pi: read,grep,find,ls. */
  tools?: string[];
  timeoutS: number;
  /** Run as a background job and deliver the answer when ready. Default: true for slow settings. */
  background: boolean;
  /** Attach the harness state packet (champion, levers, findings, recent experiments). */
  statePacket: boolean;
  /** Extra files always included (hardware facts, SDK constraints), relative to the workspace. */
  context: string[];
  /** kind command: argv with {model} {effort}; the brief goes on stdin. */
  command?: string[];
  /** Run by the harness only (the overseer), not offered to the agent. */
  internal?: boolean;
  /** Reuse a saved answer to the same brief (default true). The implementer's work is never a cached answer. */
  cache: boolean;
  /** kind pi: extension files loaded with -e although discovery is off (-ne), e.g. the guard for a companion that edits. */
  extensions: string[];
  /**
   * kind pi: keep the session file (companion/sessions/<id>/) instead of --no-session, so its requests and cost are
   * on record (the answer gets a cost line; <id>.usage.json). The implementer's spend is half of what it replaces.
   */
  keepSession: boolean;
}

const SLOW = new Set(["xhigh", "max"]);

const PI_READ_TOOLS = ["read", "grep", "find", "ls"];
const HARNESS_EXT = (f: string) => path.resolve(import.meta.dirname, "..", "extensions", f);

/**
 * The implementer (loom_implement): a cheaper model that carries out a change the main agent decided, in a fresh
 * context, and reports back. In the week of 2026-11-29, edit, build, bench and poll turns were two thirds of Neon's
 * spend, each riding a ~335k context they do not need; replayed with these episodes on the implementer model, -20 to -26%
 * (docs/cost-analysis-2026-12.md). The main agent keeps reading, analysis and every decision.
 */
export const IMPLEMENTER_ROLE = `You implement one change that a senior engineer has already designed, in an AMD Loom model port (GPU kernels in Loom IR and the serving code around them). The brief says what to change, where, and how to check it. Do exactly that:
- Read only what you need to make the change. Do not redesign, widen the scope, or "improve" nearby code; if the brief is wrong or impossible, stop and say why instead of guessing.
- Edit with small exact replacements; write whole files only for new files.
- Build and run the checks the brief names (compile, lint, CPU tests, microbenchmarks). Fix your own build errors. Do not run trials, commit, push, stash, reset or delete work you did not create, kill processes by name, or upload anything.
- Keep long output in log files and read only the lines that matter.
End with this report and nothing after it (at most 3000 characters):
STATUS: done | partial | blocked
CHANGED: one line per file: path and what changed
VERIFIED: each command you ran and its result (pass/fail, the numbers that matter)
LOGS: paths of full logs
NOTES: deviations from the brief, doubts, anything the engineer must check`;

/** Built-ins, used when the config does not define a companion of that name. `model` is the config's piModel. */
export function builtinCompanions(model = ""): Record<string, Partial<Companion>> {
  return {
    designer: {
      kind: "pi",
      model,
      effort: "xhigh",
      role: "You are a senior GPU kernel and compiler engineer advising an engineer who is optimizing an AMD Loom model port. Be quantitative and concrete: exact math, expected savings in microseconds, risks, and the smallest experiment that would test each idea. Say what you are unsure of.",
      tools: [...PI_READ_TOOLS],
    },
    // Woken by events, not by the agent (lib/overseer.ts); it answers with one JSON action.
    overseer: {
      kind: "pi",
      model,
      effort: "high",
      role: OVERSEER_ROLE,
      tools: [...PI_READ_TOOLS],
      background: true,
      internal: true,
    },
    // Forecasts each open candidate's gain for the ranking (lib/ranker.ts); run by the harness, not the agent.
    ranker: {
      kind: "pi",
      model,
      effort: "high",
      role: RANKER_ROLE,
      tools: [...PI_READ_TOOLS],
      background: true,
      statePacket: false,
      internal: true,
      timeoutS: 1800,
    },
    // Writes the research brief before a scheduled scout run (lib/research.ts); run by the harness, not the agent.
    planner: {
      kind: "pi",
      model,
      effort: "high",
      role: PLANNER_ROLE,
      tools: [...PI_READ_TOOLS],
      background: true,
      statePacket: false,
      internal: true,
      timeoutS: 1800,
    },
    // loom_implement, not the companion tool: edits, builds and checks, then a structured report (IMPLEMENTER_ROLE).
    implementer: {
      kind: "pi",
      model,
      effort: "high",
      role: IMPLEMENTER_ROLE,
      tools: [...PI_READ_TOOLS, "edit", "write", "bash"],
      background: true,
      statePacket: false,
      timeoutS: 3600,
      cache: false,
      keepSession: true,
      // edit-economy: loom_map, loom_symbol and range edits instead of whole-file reads and rewrites (implementers read
      // 156M characters in 5 days, 43% of their context); wrapup: a report before the time limit.
      extensions: [HARNESS_EXT("loom-guard.ts"), HARNESS_EXT("spill.ts"), HARNESS_EXT("edit-economy.ts"), HARNESS_EXT("wrapup.ts")],
    },
    reviewer: {
      kind: "pi",
      model,
      effort: "high",
      role: "You review kernel and harness changes for correctness bugs, numerical issues, and regressions. Be specific: file, line, why it is wrong, and a failing case. Do not praise.",
      tools: [...PI_READ_TOOLS],
    },
  };
}

const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max", "minimal", "off"]);

/** Merge built-ins, config and runtime overrides into validated companions. Later layers win per field. */
export function resolveCompanions(cfg: Pick<LoomConfig, "companions"> & { piModel?: string }, overrides: Record<string, Record<string, unknown>> = {}): Record<string, Companion> {
  const builtins = builtinCompanions(cfg.piModel);
  const names = new Set([...Object.keys(builtins), ...Object.keys(cfg.companions), ...Object.keys(overrides)]);
  const out: Record<string, Companion> = {};
  for (const name of names) {
    if (!/^[\w-]{1,32}$/.test(name)) throw new Error(`companion name must match [\\w-]{1,32}: ${name}`);
    const raw: Record<string, any> = { ...builtins[name], ...(cfg.companions[name] ?? {}), ...(overrides[name] ?? {}) };
    const kind = raw.kind as Kind;
    if (!["claude", "pi", "command"].includes(kind)) throw new Error(`companion ${name}: kind must be claude, pi or command`);
    // A built-in without a model (no piModel) fails when it is run (buildCommand), not when the set is resolved.
    if (!raw.model && kind !== "command" && !(name in builtins)) throw new Error(`companion ${name}: model is required`);
    if (raw.effort !== undefined && !EFFORTS.has(raw.effort)) throw new Error(`companion ${name}: effort must be one of ${[...EFFORTS].join(", ")}`);
    if (kind === "command" && (!Array.isArray(raw.command) || !raw.command.length)) throw new Error(`companion ${name}: kind command needs a command array`);
    const timeoutS = Number(raw.timeoutS ?? (SLOW.has(raw.effort) ? 2400 : 900));
    out[name] = {
      name,
      kind,
      model: String(raw.model ?? ""),
      effort: raw.effort,
      role: raw.role,
      tools: raw.tools,
      timeoutS,
      background: raw.background ?? (SLOW.has(raw.effort) || timeoutS > 180),
      statePacket: raw.statePacket ?? true,
      context: Array.isArray(raw.context) ? raw.context.map(String) : [],
      command: raw.command,
      internal: raw.internal === true,
      cache: raw.cache !== false,
      extensions: Array.isArray(raw.extensions) ? raw.extensions.map(String) : [],
      keepSession: raw.keepSession === true,
    };
  }
  return out;
}

const CLAUDE_TO_PI_TOOL: Record<string, string> = { Read: "read", Grep: "grep", Glob: "find" };
const PI_TO_CLAUDE_TOOL: Record<string, string | undefined> = { read: "Read", grep: "Grep", find: "Glob", ls: undefined };

export interface BuildCommandOpts {
  /** Workspace skills directory (e.g. cfg.skillsDir) to attach via `--skill` for pi companions when it exists. */
  skillsDir?: string;
  /** Pass `-nc` to pi so workspace AGENTS.md/CLAUDE.md are not auto-loaded (used for stateless rewrites). */
  noContext?: boolean;
  /** Trailing user prompt appended after stdin for pi. */
  prompt?: string;
  /** pi: keep the session in this directory instead of --no-session. */
  sessionDir?: string;
}

/** The exact command for a companion. The brief is passed on stdin, never on the command line. */
export function buildCommand(c: Companion, cwd: string, opts: BuildCommandOpts = {}): { cmd: string; args: string[]; env?: Record<string, string> } {
  if (!c.model && c.kind !== "command") throw new Error(`companion ${c.name}: no model; set piModel (or companions.${c.name}.model) in loom-distro.json`);
  if (c.kind === "claude") {
    const args = ["-p", "--model", c.model];
    if (c.effort) args.push("--effort", c.effort);
    const mapped = [...new Set((c.tools ?? []).map((t) => (t in PI_TO_CLAUDE_TOOL ? PI_TO_CLAUDE_TOOL[t] : t)).filter((t): t is string => !!t))];
    args.push("--no-session-persistence", "--tools", mapped.join(","), "--output-format", "text");
    if (c.role) args.push("--append-system-prompt", c.role);
    return { cmd: "claude", args };
  }
  if (c.kind === "pi") {
    const args = ["--print", ...(opts.sessionDir ? ["--session-dir", opts.sessionDir] : ["--no-session"]), "-ne", "-ns", "--no-mcp"];
    if (opts.noContext) args.push("-nc");
    if (opts.skillsDir && fs.existsSync(opts.skillsDir)) args.push("--skill", opts.skillsDir);
    args.push("--model", c.model);
    if (c.effort) args.push("--thinking", c.effort);
    if (c.tools && c.tools.length === 0) {
      args.push("-nt");
    } else {
      const mapped = [...new Set((c.tools ?? PI_READ_TOOLS).map((t) => CLAUDE_TO_PI_TOOL[t] ?? t))];
      args.push("--tools", mapped.join(","));
    }
    for (const e of c.extensions ?? []) args.push("-e", e);
    if (c.role) args.push("--append-system-prompt", c.role);
    args.push(opts.prompt ?? "Answer the question in the input above.");
    return { cmd: "pi", args, env: { PI_SUBAGENT_DEPTH: "1" } };
  }
  const [cmd, ...rest] = c.command!;
  return { cmd, args: rest.map((a) => a.replace(/\{model\}/g, c.model).replace(/\{effort\}/g, c.effort ?? "")) };
}

/* ------------------------------------------------------------------------------------------ */
/* brief                                                                                       */

export interface FileRef {
  path: string;
  symbol?: string;
  start?: number;
  end?: number;
}

export interface AskInput {
  name: string;
  question: string;
  files?: Array<string | FileRef>;
  /** Overrides the companion's default of foreground or background. */
  background?: boolean;
}

export async function buildBrief(run: Runner, cwd: string, input: Pick<AskInput, "question" | "files">, maxChars: number): Promise<{ brief: string; fileKey: string }> {
  const parts: string[] = [`# Question\n${input.question.trim()}`];
  const hash = createHash("sha256");
  for (const f of input.files ?? []) {
    const ref: FileRef = typeof f === "string" ? { path: f } : f;
    const file = resolveInside(cwd, ref.path);
    const text = fs.readFileSync(file, "utf-8");
    let start = ref.start;
    let end = ref.end;
    if (ref.symbol) {
      const found = findSymbol((await indexPython(run, text)).symbols, ref.symbol);
      if (!found.length) throw new Error(`no symbol ${ref.symbol} in ${ref.path}`);
      start = found[0].start;
      end = found[0].end;
    }
    const lines = text.split("\n");
    if (start === undefined && lines.length > 800) {
      throw new Error(`${ref.path} is ${lines.length} lines; pass a symbol or a start/end range, or just name the file in your question (the companion can read it)`);
    }
    const body = start === undefined ? sliceWithNumbers(text, 1, lines.length, 800) : sliceWithNumbers(text, start, end ?? lines.length, 800);
    parts.push(`# ${ref.path}${start !== undefined ? ` (lines ${start}-${end ?? lines.length})` : ""}\n${body}`);
    hash.update(ref.path + "\0" + body + "\0");
  }
  const brief = redact(parts.join("\n\n"));
  if (brief.length > maxChars) throw new Error(`the brief is ${brief.length} characters (limit ${maxChars}); narrow the files or ranges`);
  return { brief, fileKey: hash.digest("hex") };
}

/**
 * What the harness already knows, as context for the companion: measured baselines, levers with their
 * measured reasons, findings, recent experiments. The agent's hand-typed numbers in the Inkling briefs
 * duplicated this; here they come from the ledger and cannot be mistyped.
 */
export function statePacket(cfg: LoomConfig, ledger: Ledger, now = Date.now()): string {
  const state = readState(cfg.stateDir);
  return buildSummary({
    userMessages: [],
    standingRules: standingRules(cfg.stateDir),
    queue: formatQueue(items(cfg.stateDir)),
    ledger,
    champion: state.champion ? { label: state.champion.label, metrics: state.champion.metrics } : undefined,
    targets: state.targets,
    budget: state.budget ? { leftMin: budgetLeftMin(state, now), totalMin: state.budget.totalMin } : undefined,
    includeHandoff: false,
    maxChars: 9000,
  }).replace(/^# Session state[^\n]*\n\n/, "# Current state of the optimization (from the harness ledger)\n\n");
}

export function readContextFiles(cwd: string, files: string[], maxEach = 12_000): string {
  return files
    .map((f) => {
      const text = fs.readFileSync(resolveInside(cwd, f), "utf-8");
      return `# ${f}\n${text.length > maxEach ? `${text.slice(0, maxEach)}\n[... truncated]` : text}`;
    })
    .join("\n\n");
}

/* ------------------------------------------------------------------------------------------ */
/* running                                                                                     */

export interface CompanionResult {
  answer: string;
  cached: boolean;
  id: string;
  file: string;
  seconds: number;
}

export interface Prepared {
  id: string;
  file: string;
  companion: Companion;
  brief: string;
  cached?: string;
}

/** Build the full brief and its cache identity. Does not run anything. */
export async function prepare(run: Runner, cfg: LoomConfig, ledger: Ledger, c: Companion, input: AskInput, maxBriefChars = 160_000): Promise<Prepared> {
  if (!input.question.trim()) throw new Error("`question` is required");
  const { brief: body, fileKey } = await buildBrief(run, cfg.workspace, input, maxBriefChars);
  const packet = c.statePacket ? statePacket(cfg, ledger) : "";
  const ctx = c.context.length ? readContextFiles(cfg.workspace, c.context) : "";
  const mem = readWorkspaceMemory(cfg.workspace);
  const brief = redact([packet, ctx, mem, body].filter(Boolean).join("\n\n---\n\n"));
  const identity = JSON.stringify([c.kind, c.model, c.effort, c.role, c.tools, input.question.trim(), fileKey, packet, ctx, mem]);
  // An uncached companion's brief is never the same request twice: the workspace it acts on has changed.
  const id = createHash("sha256").update(c.cache ? identity : `${identity}${Date.now()}${Math.random()}`).digest("hex").slice(0, 16);
  const dir = path.join(cfg.stateDir, "companion");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.md`);
  return { id, file, companion: c, brief, cached: c.cache && fs.existsSync(file) ? fs.readFileSync(file, "utf-8") : undefined };
}

/** A provider-side end of a run that is worth resuming. */
const TRANSIENT = /content_filter|finish_reason:?\s*(?:other|recitation)|\bterminated\b|ECONNRESET|socket hang up|overloaded|\b(?:502|503|504)\b/i;

/** Run the companion and write the answer to disk before returning it, so it is never lost. */
export async function execute(run: Runner, cfg: LoomConfig, p: Prepared, now: () => number = Date.now): Promise<CompanionResult> {
  if (p.cached !== undefined) return { answer: p.cached, cached: true, id: p.id, file: p.file, seconds: 0 };
  const c = p.companion;
  const t0 = now();
  const sessionDir = c.kind === "pi" && c.keepSession ? path.join(cfg.stateDir, "companion", "sessions", p.id) : undefined;
  const spec = buildCommand(c, cfg.workspace, { skillsDir: !c.internal && (c.tools?.length ?? 1) > 0 ? cfg.skillsDir : undefined, sessionDir });
  // extensions/wrapup.ts: told to report at 75% of the time limit, before it is killed.
  const env = { ...spec.env, ...(sessionDir ? { LOOM_WRAPUP_AT: String(t0 + c.timeoutS * 750) } : {}) };
  let r = await run(spec.cmd, spec.args, { input: p.brief, timeoutMs: c.timeoutS * 1000, cwd: cfg.workspace, env });
  // A run the provider cut off (the implementer model's content_filter: 81 of 544 implementer runs, 2026-12-06..10; a dropped
  // connection) resumes its saved session instead of losing its work, up to twice, within the time limit.
  for (let retry = 0; retry < 2 && sessionDir && !r.timedOut && r.code !== 0 && TRANSIENT.test(`${r.stderr}\n${r.stdout}`); retry++) {
    const left = c.timeoutS * 1000 - (now() - t0);
    if (left < 60_000) break;
    const args = [...spec.args.slice(0, -1), "--continue", "Your previous run was cut off by the provider. Continue from where you stopped, then end with your report."];
    r = await run(spec.cmd, args, { input: "", timeoutMs: left, cwd: cfg.workspace, env });
  }
  const seconds = (now() - t0) / 1000;
  const errFile = p.file.replace(/\.md$/, ".err");
  if (r.timedOut) {
    fs.writeFileSync(errFile, `${c.name} (${c.model}) did not answer within ${c.timeoutS}s`);
    throw new Error(`${c.name} (${c.model}) did not answer within ${c.timeoutS}s. Raise timeoutS for this companion in loom-distro.json; the question was not lost: ${p.file.replace(/\.md$/, ".brief.md")}`);
  }
  if (r.code !== 0 || !r.stdout.trim()) {
    const msg = `${spec.cmd} failed (exit ${r.code}): ${tailText(r.stderr || r.stdout, 300)}`;
    fs.writeFileSync(errFile, msg);
    throw new Error(msg);
  }
  let answer = redact(r.stdout.trim());
  if (sessionDir) {
    const u = sessionUsage(sessionDir);
    fs.writeFileSync(p.file.replace(/\.md$/, ".usage.json"), JSON.stringify({ ...u, model: c.model, seconds, sessionDir }));
    answer += `\n\n[${c.name} cost: ${formatUsage(u)}; session ${sessionDir}]`;
  }
  fs.writeFileSync(p.file, answer);
  fs.rmSync(errFile, { force: true });
  return { answer, cached: false, id: p.id, file: p.file, seconds };
}

export interface Usage {
  requests: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  /** pi's cost from ~/.pi/agent/models.json prices. */
  cost: number;
}

/** The summed usage of every assistant message in the pi session files under `dir`. */
export function sessionUsage(dir: string): Usage {
  const u: Usage = { requests: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, cost: 0 };
  let files: string[] = [];
  try {
    files = fs.readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".jsonl"));
  } catch {
    return u;
  }
  for (const f of files) {
    for (const line of fs.readFileSync(path.join(dir, f), "utf-8").split("\n")) {
      if (!line.includes('"usage"')) continue;
      let m: any;
      try {
        m = JSON.parse(line).message;
      } catch {
        continue;
      }
      if (m?.role !== "assistant" || !m.usage) continue;
      u.requests++;
      u.input += m.usage.input ?? 0;
      u.cacheRead += m.usage.cacheRead ?? 0;
      u.cacheWrite += m.usage.cacheWrite ?? 0;
      u.output += m.usage.output ?? 0;
      u.cost += m.usage.cost?.total ?? 0;
    }
  }
  return u;
}

export const formatUsage = (u: Usage) =>
  `${u.requests} requests, ${((u.input + u.cacheRead + u.cacheWrite) / 1e3).toFixed(0)}k tokens in (${(u.cacheRead / 1e3).toFixed(0)}k cached), ${(u.output / 1e3).toFixed(1)}k out, $${u.cost.toFixed(2)}`;

/** Save the brief beside the answer, so a failed or timed-out question can be replayed without retyping. */
export function saveBrief(p: Prepared): void {
  fs.writeFileSync(p.file.replace(/\.md$/, ".brief.md"), p.brief);
}

/** The message delivered when a background companion finishes: the head of the answer, and where the rest is. */
export function formatDone(name: string, model: string, effort: string | undefined, r: { answer: string; seconds: number; file: string }, maxChars = 3500): string {
  const head = r.answer.length > maxChars ? `${r.answer.slice(0, maxChars)}\n[... ${r.answer.length - maxChars} more characters: ${r.file}]` : r.answer;
  return `Companion ${name} (${model}${effort ? ` ${effort}` : ""}) answered in ${(r.seconds / 60).toFixed(1)} min:\n\n${head}`;
}

export const askedPerSession = { count: 0 };
