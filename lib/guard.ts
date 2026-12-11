/**
 * Loom-specific guard rules for the bash tool, and a loop breaker for any tool.
 *
 * These encode rules the user wrote down after real incidents (see the
 * loom-model-port-hard-rules memory) and failures seen in sessions: killing
 * servers by name (it can stop another run), starting GPU work while someone
 * else is using the GPU, uploading to Hugging Face, compiling llama.cpp, piping
 * a long script through `| tail` (hung weaver's trials), and repeating one call
 * forever (a gemma4 port re-ran one `sed` for about 9 hours).
 *
 * A denial returns the reason to the model, so it can choose another route.
 * pi-distro's guard.ts covers destructive filesystem operations; this is additive.
 */

import { createHash } from "node:crypto";
import * as path from "node:path";
import { REMOTE_PROGRAMS } from "./config.ts";
import type { Proc } from "./gpu.ts";

export interface GuardState {
  /** GPU-holding processes that this harness did not start. */
  foreignGpu: Proc[];
  /** A qualify/finalize job owns the GPU. */
  markerPresent: boolean;
  maxBashTimeoutS: number;
  /** rules.maxSleepS: a bash call that would sleep this long waits inside the turn (0: no limit). */
  maxSleepS?: number;
}

export interface Denial {
  reason: string;
}

const GPU_PROG = "(?:loom-serve|llama-server|llama-bench|llama-cli|vllm)";
// Workspace scripts that start a server on the GPU (Inkling's, and the Qwen3.5 workspace's: smoke, logit parity, the
// setup chains, the self-consistency gate).
const LAUNCHERS = /\b(?:serve\.sh|gates\.sh|qualify\.sh|finalize\.sh|perf\.py|c4_steady\.py|ab\.sh|bench_fast\.py|bench_longctx\.py|bench_dec\.py|bench_dspark\.py|llamacpp_server\.sh|smoke\.py|logit_parity\.py|setup_\w+_chain\.sh|gate_self_consistency\.py)\b/;
const LONG_SCRIPTS = /\b(?:qualify\.sh|finalize\.sh|gates\.sh|serve\.sh|port\.sh|ab\.sh)\b/;

const GPU_BIN = new RegExp(`^${GPU_PROG}$`);
const LAUNCH_SCRIPT = new RegExp(`^${LAUNCHERS.source}$`);
const WRAPPERS = new Set(["nohup", "exec", "setsid", "time", "env", "sudo", "stdbuf", "nice", "ionice", "timeout"]);
const INTERPRETERS = /^(?:bash|sh|zsh|python3?|python3?\.\d+|node)$/;

/** Drop heredoc bodies and the contents of quoted strings, keeping `bash -c "..."` payloads for a second look. */
function simplify(cmd: string): { text: string; payloads: string[] } {
  const payloads: string[] = [];
  let out = cmd;
  out = out.replace(/<<-?\s*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n\s*\2(?=\n|$)/g, (m) => m.split("\n")[0].replace(/<<-?\s*['"]?\w+['"]?/, ""));
  out = out.replace(/\b(?:ba|z|da)?sh\s+-l?c\s+(?:'([^']*)'|"([^"]*)")/g, (m, a, b) => {
    payloads.push(a ?? b);
    return "bash -c _";
  });
  // Keep quoted words (a script path is often quoted) but neutralise separators inside quotes.
  out = out.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, (m) => ` ${m.slice(1, -1).replace(/[;|&\n`()$]/g, " ")} `);
  return { text: out, payloads };
}

function segmentStartsGpu(segment: string): boolean {
  if (/(?:^|\s)(?:--help|-h|--version)(?:\s|$)/.test(segment)) return false; // asking for help does not use the GPU
  const toks = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < toks.length && (/^\w+=/.test(toks[i]) || WRAPPERS.has(toks[i]) || (toks[i - 1] === "timeout" && /^\d/.test(toks[i])) || (toks[i - 1] === "nice" && /^-/.test(toks[i])))) i++;
  const first = toks[i];
  if (!first) return false;
  const base = first.split("/").pop()!;
  if (GPU_BIN.test(base) || LAUNCH_SCRIPT.test(base)) return true;
  if (INTERPRETERS.test(base)) {
    const arg = toks.slice(i + 1).find((t) => !t.startsWith("-"));
    return !!arg && LAUNCH_SCRIPT.test(arg.split("/").pop()!);
  }
  return false;
}

/** True when the command starts (not merely mentions) a GPU program or a script that does. */
function launchesGpu(cmd: string): boolean {
  const { text, payloads } = simplify(cmd);
  const segs = text.split(/\n|;|&&|\|\||\||&(?!>)|\$\(|`|\(/);
  if (segs.some(segmentStartsGpu)) return true;
  return payloads.some(launchesGpu);
}

const LONG_BIN = /^(?:qualify\.sh|finalize\.sh|gates\.sh|port\.sh)$/; // the scripts whose _lib.sh restarts servers in the background
// `tee` is deliberately absent: it also writes the log file, and 13 `gates.sh | tee` runs in the Inkling session all returned.
const PIPE_SINK = /^(?:tail|head|grep|sed|awk|less|more)$/;

/** First command word and, for an interpreter, its script argument, after env assignments and wrappers. */
function commandOf(segment: string): { prog: string; script?: string } | undefined {
  const toks = segment.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < toks.length && (/^\w+=/.test(toks[i]) || WRAPPERS.has(toks[i]) || (toks[i - 1] === "timeout" && /^\d/.test(toks[i])))) i++;
  if (!toks[i]) return undefined;
  const prog = toks[i].split("/").pop()!;
  if (INTERPRETERS.test(prog)) {
    const arg = toks.slice(i + 1).find((t) => !t.startsWith("-"));
    return { prog, script: arg?.split("/").pop() };
  }
  return { prog };
}

/** A long script is executed and its output goes through a pipe to tail/head/tee/grep. */
function pipesLongScript(cmd: string): boolean {
  const { text, payloads } = simplify(cmd);
  for (const line of text.split(/\n|;|&&|\|\|/)) {
    const stages = line.split(/\|(?!\|)/);
    for (let i = 0; i + 1 < stages.length; i++) {
      const c = commandOf(stages[i]);
      const runsLong = !!c && (LONG_BIN.test(c.prog) || (!!c.script && LONG_BIN.test(c.script)));
      const next = commandOf(stages[i + 1]);
      if (runsLong && next && PIPE_SINK.test(next.prog)) return true;
    }
  }
  return payloads.some(pipesLongScript);
}

export const killsServers = (command: string): boolean =>
  new RegExp(`\\b(?:pkill|killall)\\b[^|;&\\n]*\\b${GPU_PROG}\\b`).test(command) ||
  new RegExp(`${GPU_PROG}[^\\n]*\\|\\s*xargs\\b[^\\n]*\\bkill\\b`).test(command) ||
  new RegExp(`\\bkill\\b[^\\n]*\\$\\(\\s*pgrep\\b[^)]*${GPU_PROG}`).test(command);

const SLEEP = /(?:^|[;&|\n(]|\bdo\b|\bthen\b|\belse\b)\s*sleep\s+(\d+(?:\.\d+)?)([smh]?)(?![\w.])/g;
const UNIT: Record<string, number> = { "": 1, s: 1, m: 60, h: 3600 };

/**
 * How long a bash command would wait in the turn by sleeping, when that is a wait and not a pause: one sleep of at
 * least maxS seconds, a counted loop (`for i in $(seq 1 36)`, `{1..36}`) whose sleeps add up to 2 x maxS, or a
 * while/until loop that sleeps maxS/4 or more per round (polling something slow; a server start polls every second or
 * two). Only sleeps the shell runs count: not heredoc bodies or quoted text (a script being written), but `bash -c`
 * payloads do. The week of 2026-11-29 had 1,351 such calls, 232 hours of blocked sessions, each ending in a cold
 * re-send of a ~350k context (docs/cost-analysis-2026-12.md). Returns the seconds, or undefined.
 */
export function sleepWait(command: string, maxS: number): number | undefined {
  if (!maxS) return undefined;
  const { text, payloads } = simplify(command);
  for (const p of payloads) {
    const inner = sleepWait(p, maxS);
    if (inner !== undefined) return inner;
  }
  const shell = text.replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, " _ ");
  const sleeps = [...shell.matchAll(SLEEP)].map((m) => Number(m[1]) * UNIT[m[2]]);
  if (!sleeps.length) return undefined;
  const longest = Math.max(...sleeps);
  if (longest >= maxS) return longest;
  const each = sleeps.reduce((a, b) => a + b, 0);
  const counted = /\bfor\b[^;\n]*\bin\b[^;\n]*(?:\$\(\s*seq\s+(?:(\d+)\s+)?(\d+)\s*\)|\{(\d+)\.\.(\d+)\})/.exec(shell);
  if (counted) {
    const [lo, hi] = counted[2] !== undefined ? [Number(counted[1] ?? 1), Number(counted[2])] : [Number(counted[3]), Number(counted[4])];
    const total = Math.max(0, hi - lo + 1) * each;
    if (total >= 2 * maxS) return total;
  }
  if (/\b(?:while|until)\b/.test(shell) && longest >= maxS / 4) return longest;
  return undefined;
}

const foreignList = (st: GuardState) => st.foreignGpu.map((p) => `${p.comm} (pid ${p.pid}, running ${Math.round(p.etimes / 60)} min)`).join(", ");

/** A command that would record a release approval (lib/releaserecipe.ts): a person's decision, never an agent's. */
export function approvesRelease(command: string): Denial | undefined {
  if (/\bloom-pi\s+submit\s+approve-release\b|\bloom-pi\s+decide\b[^\n]*\bapprove\s+release\b|\bapproveRelease\s*\(/i.test(command)) {
    return { reason: "Approving a release to publish is a person's decision (the user or the overseer), never this session's. Say the release is ready (it told the overseer already) and work on something else." };
  }
  return undefined;
}

export function checkCommand(command: string, st: GuardState, timeoutS?: number): Denial | undefined {
  const approval = approvesRelease(command);
  if (approval) return approval;
  // Killing GPU servers by name or by a process filter would also stop another run's server.
  if (killsServers(command) && st.foreignGpu.length) {
    return { reason: `This would stop servers by name, and ${foreignList(st)} is not yours: another run is using the GPU. Stop only what you started: job_stop for a job; loom_try cleans up its own servers.` };
  }
  // Hugging Face uploads belong to the user (a dry run is fine).
  if (/\b(?:hf|huggingface-cli)\s+upload\b|\bgit\s+push\b[^\n]*huggingface\.co|publish_package\.py"?\s+upload\b/.test(command) && !/--dry-run\b/.test(command)) {
    return { reason: "Never upload to Hugging Face: the user pushes. Use --dry-run, or prepare pub/ and verify it with loom-fetch." };
  }
  // Baselines come from releases.
  if (/\bgit\s+clone\b[^\n]*llama\.cpp|\bcmake\b[^\n]*llama\.cpp|(?:cd|-C)\s+\S*llama\.cpp\S*[^\n]*\bmake\b/.test(command)) {
    return { reason: "Don't compile llama.cpp: baselines come from the lemonade ROCm release or ggml-org Vulkan builds (see the llama.cpp baseline sources note)." };
  }
  // A long script through a pipe can hang on a server it restarted in the background.
  if (pipesLongScript(command)) {
    return { reason: "Don't pipe a long script through tail/head/grep: a server it restarts can keep the pipe open and hang the call (weaver's trials hung this way before loom-skills f6b9f31). Run it with job_start, or redirect to a log file and read the tail afterwards." };
  }
  const slept = sleepWait(command, st.maxSleepS ?? 0);
  if (slept !== undefined) {
    return {
      reason: `This waits in the turn by sleeping (${Math.round(slept)}s): the session sits open meanwhile, and the request after it re-sends your whole context uncached. Start the work with job_start (its end wakes you), wait on a job you started with job_status name wait, or end your turn (trial results and job ends wake you). To wait on something outside the harness (a remote run, a CI job), put the wait itself in a job: job_start with cmd 'until <check>; do sleep 60; done'.`,
    };
  }
  if (timeoutS !== undefined && timeoutS > st.maxBashTimeoutS) {
    return { reason: `A foreground timeout of ${timeoutS}s blocks the whole turn (limit ${st.maxBashTimeoutS}s). Start it with job_start; you will be told when it finishes.` };
  }
  // Starting GPU work while someone else is on the GPU.
  if (launchesGpu(command)) {
    if (st.foreignGpu.length) {
      return { reason: `${foreignList(st)} is using the GPU and is not yours: another run is in progress. Wait for it; do not start GPU work now.` };
    }
    if (st.markerPresent) return { reason: "A qualify or finalize job owns the GPU right now. Wait for it to finish." };
  }
  return undefined;
}

/** Commands that read or lightly edit files: allowed while a measurement runs. Everything else is held. */
const LIGHT = new Set(["cat", "less", "more", "head", "tail", "grep", "egrep", "fgrep", "rg", "sed", "awk", "cut", "sort", "uniq", "wc", "ls", "find", "stat", "du", "df", "file", "diff", "cmp", "echo", "printf", "pwd", "which", "jq", "tr", "basename", "dirname", "realpath", "readlink", "date", "true", "false", "test", "[", "cd", "nl", "tee", "column", "xxd", "od", "sleep"]);
const HEAVY_GIT = new Set(["gc", "repack", "clone", "fetch", "pull", "fsck", "prune", "archive"]);

/** True when every stage of the command is a light read or edit (cat, grep, sed, git status/diff, ...), or runs remotely. */
export function isLight(command: string, remote: string[] = REMOTE_PROGRAMS): boolean {
  const { text, payloads } = simplify(command);
  if (payloads.length) return false; // bash -c "...": judge conservatively
  for (const seg of text.split(/\n|;|&&|\|\||\||&(?!>)/)) {
    const toks = seg.trim().split(/\s+/).filter(Boolean);
    let i = 0;
    while (i < toks.length && /^\w+=/.test(toks[i])) i++;
    const prog = toks[i]?.split("/").pop();
    if (!prog) continue;
    if (prog === "git") {
      const sub = toks.slice(i + 1).find((t) => !t.startsWith("-"));
      if (!sub || HEAVY_GIT.has(sub)) return false;
      continue;
    }
    if (!LIGHT.has(prog) && !remote.includes(prog)) return false;
  }
  return true;
}

export interface Measuring {
  trial: string;
  stage: string;
  since: string;
}

/** Hold CPU-heavy commands while a timed stage runs: on this APU, CPU activity changes what the GPU measures. */
export function checkQuiet(command: string, measuring: Measuring | undefined, now = Date.now(), remote: string[] = REMOTE_PROGRAMS): Denial | undefined {
  if (!measuring) return undefined;
  const ageMin = (now - Date.parse(measuring.since)) / 60000;
  if (!(ageMin >= 0) || ageMin > 180) return undefined; // a stale marker from a crashed runner does not block forever
  if (isLight(command, remote)) return undefined;
  return {
    reason: `${measuring.trial} is in a timed stage (${measuring.stage}, ${Math.round(ageMin)} min so far). CPU-heavy commands would distort the measurement on this machine, so this one is held. Do light work now (read, edit, loom_note, a companion question) and run it when the result arrives.`,
  };
}

/** Whether a bash command is worth the cost of listing processes. */
export const needsGpuCheck = (command: string): boolean => launchesGpu(command) || killsServers(command);

/**
 * `export LOOM_SKILL_DIR=...` is boilerplate the model retypes in front of many commands. If a command uses the
 * variable without setting it, prepend the export, choosing the skill the command's own paths mention.
 */
export function skillDirPrelude(command: string, skillsDir: string): string | undefined {
  if (!/\$\{?LOOM_SKILL_DIR\}?/.test(command) || /\bLOOM_SKILL_DIR=/.test(command)) return undefined;
  const mentioned = /skills\/(loom-[\w-]+)\//.exec(command);
  const skill = mentioned ? mentioned[1] : "loom-optimize";
  return `export LOOM_SKILL_DIR=${path.join(skillsDir, skill)}; export LOOM_SKILLS_ROOT=${skillsDir}\n`;
}

/** Blocks the Nth consecutive identical call. A different call in between resets the count. */
export class LoopBreaker {
  private last = "";
  private n = 0;
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  static signature(tool: string, input: unknown): string {
    let norm: unknown = input;
    if (tool === "bash" && typeof (input as any)?.command === "string") norm = (input as any).command.replace(/\s+/g, " ").trim();
    return createHash("sha1").update(tool + "\0" + JSON.stringify(norm)).digest("hex");
  }

  record(tool: string, input: unknown): Denial | undefined {
    const sig = LoopBreaker.signature(tool, input);
    this.n = sig === this.last ? this.n + 1 : 1;
    this.last = sig;
    if (this.n >= this.limit) {
      return { reason: `You have made this exact ${tool} call ${this.n} times in a row. Repeating it will not give a different answer. Read the result you already have, change the call, or take a different approach.` };
    }
    return undefined;
  }

  reset(): void {
    this.last = "";
    this.n = 0;
  }
}
