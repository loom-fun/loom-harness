/**
 * The polling detector (docs/redesign-2026-11-25.md F4.4). An agent that waits on a job or trial by checking its status
 * or tailing its log turn after turn pays a full request (often a cache read of 150k tokens) per check, and learns
 * nothing it would not be told: the job's end wakes it. After `turns` consecutive turns made only of such checks while
 * something runs, the harness says so once, for that wait.
 */

/** Tools that only look at status (loom_block only says what the agent waits for). */
const STATUS_TOOLS = new Set(["job_status", "job_tail", "loom_status", "loom_trial", "loom_block"]);

/** Shell commands that only look: one piece of a pipeline or list, by its first word (and subcommand). */
const LOOK = /^(?:sleep|tail|head|cat|less|ls|wc|grep|rg|ps|pgrep|date|echo|printf|true|test|\[|nvidia-smi|rocm-smi|amd-smi|uptime|free|df|du|stat|watch)\b|^(?:\S*\/)?loom-pi\s+(?:status|events|digest|gpu\s+status|mail\s+(?:inbox|posts|status))\b|^git\s+(?:status|log|diff\s+--stat)\b/;

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** `[timeout N] [path/]BOX log|status|wait`: a box wrapper (named after a configured box) that only looks. */
function wrapperLook(part: string, wrappers: string[]): boolean {
  if (!wrappers.length) return false;
  return new RegExp(`^(?:timeout\\s+\\d+\\s+)?(?:\\S*\\/)?(?:${wrappers.map(esc).join("|")})\\s+(?:log|status|wait)\\b`).test(part);
}

/**
 * Whether one tool call only checks on something (status, a log, a sleep), changing and computing nothing. `wrappers`:
 * the configured boxes' names, for wrapper programs named after them.
 */
export function isPollingCall(toolName: string, args: any, wrappers: string[] = []): boolean {
  if (STATUS_TOOLS.has(toolName)) return true;
  if (toolName !== "bash") return false;
  const cmd = String(args?.command ?? "").trim();
  if (!cmd) return false;
  // Redirections into files and command substitution are work, not a look.
  if (/(^|[^>])>(?!&)\s*[^\s&|]|\$\(|`/.test(cmd.replace(/2>\s*\/dev\/null|>\s*\/dev\/null|2>&1/g, ""))) return false;
  // A quoted remote command is one piece: its && and || are the remote shell's.
  if (/^ssh\s/.test(cmd)) return remoteLook(cmd, wrappers);
  return cmd.split(/\s*(?:\|\||&&|;|\||\n)\s*/).filter(Boolean).every((part) => LOOK.test(part.replace(/^(?:cd\s+\S+)$/, "true")) || wrapperLook(part, wrappers));
}

/** `ssh [options] HOST "a look"`: a look on another machine (1,333 such checks on boxes, 2026-12-06..10). */
function remoteLook(part: string, wrappers: string[]): boolean {
  // Trailing local `2>&1` / `|| true` only keep a failed connection quiet (the commonest form on 2026-12-11).
  const m = /^ssh\s+(?:-[a-zA-Z]\s+\S+\s+|-[a-zA-Z]+\s+)*\S+\s+(['"])(.*)\1(?:\s*(?:2>&1|2>\s*\/dev\/null|>\s*\/dev\/null))*(?:\s*\|\|\s*true)?$/s.exec(part);
  return !!m && isPollingCall("bash", { command: m[2] }, wrappers);
}

/** One-shot event-driven wait reply when a trial or job has ETA > 2 min (Item 6). */
export function eventDrivenWaitNotice(waiting: string[], etaMin?: number): string {
  const eta = etaMin !== undefined && etaMin > 0 ? `, ETA ~${Math.round(etaMin)} min` : "";
  return `result pending (${waiting.join(", ")}${eta}); continue other work or end your turn — the result event wakes you immediately.`;
}

/** Consecutive all-polling turns while something runs; one notice per wait (the set of things waited on). */
export class PollWatch {
  private calls: Array<{ name: string; args: any }> = [];
  private streak = 0;
  private notified = new Set<string>();
  private turns: number;
  private wrappers: string[];

  constructor(turns: number, wrappers: string[] = []) {
    this.turns = turns;
    this.wrappers = wrappers;
  }

  turnStart(): void {
    this.calls = [];
  }

  tool(name: string, args: any): void {
    this.calls.push({ name, args });
  }

  /**
   * At a turn's end: `waiting` names what runs (jobs, trials); empty means nothing does. Returns the notice to send,
   * once per wait, when this is the `turns`-th consecutive turn of only checks.
   */
  turnEnd(waiting: string[], etaMin?: number): string | undefined {
    const polling = this.calls.length > 0 && this.calls.every((c) => isPollingCall(c.name, c.args, this.wrappers));
    this.calls = [];
    if (!waiting.length || !polling) {
      this.streak = 0;
      return undefined;
    }
    this.streak++;
    const key = [...waiting].sort().join(",");
    if (this.streak < this.turns || this.notified.has(key)) return undefined;
    this.notified.add(key);
    const etaPart = etaMin !== undefined && etaMin > 2 ? ` (${eventDrivenWaitNotice(waiting, etaMin)})` : "";
    return `You have checked on ${waiting.join(", ")} for ${this.streak} turns in a row without other work. Each check costs a full request and you are told when it ends. End your turn now (or do other work: prepare the next candidate, read, record findings); the result wakes you.${etaPart}`;
  }
}
