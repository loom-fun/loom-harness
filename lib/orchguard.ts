/**
 * Pure tool-call guard for the event-driven orchestrator under `pi` (extensions/orchestrator-guard.ts).
 *
 * Replaces Claude Code's `--allowedTools Read,Grep,Glob,Bash(loom-pi <subcmd>:*)`,
 * `--disallowedTools Bash(loom-pi release main:*)`, and `~/.claude/settings.json` credential deny rules:
 * - Only read-only inspection tools (`read`, `grep`, `find`, `ls`) and `bash` are permitted.
 * - `bash` may run only one bare `loom-pi` subcommand from the allowlist:
 *   `tell`, `queue`, `status`, `events`, `approve`, `decline`, or `release dev`.
 * - No shell chaining (`;`, `&&`, `||`, `|`, `&`, newline), redirection (`<`, `>`), or command substitution
 *   (backticks or `$(...)`), while allowing normal prose punctuation (such as `;`) inside quoted arguments.
 * - Credential paths (`~/.config/hf-writer`, `HF_TOKEN`, `.env`, SSH private keys) are denied on all tools.
 */

const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const ALLOWED_SUBS = new Set(["tell", "queue", "status", "events", "approve", "decline"]);
const CREDENTIAL_RE = /(?:hf-writer|HF_TOKEN|\/\.ssh\/id_[a-z0-9]+|(?:^|[\\/])\.env(?:\.|$))/i;

export interface GuardDecision {
  block: true;
  reason: string;
}

/**
 * Tokenize a single simple shell command, rejecting unquoted metacharacters and command substitution.
 * Returns the argv tokens, or `{ error }` when the command is not a single simple invocation.
 */
export function parseSingleCommand(cmd: string): { argv: string[] } | { error: string } {
  const s = cmd.trim();
  if (!s) return { error: "empty command" };
  if (/[\r\n]/.test(s)) return { error: "multiline bash commands are not allowed" };
  const argv: string[] = [];
  let cur = "";
  let inTok = false;
  let quote: "none" | "single" | "double" = "none";

  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote === "single") {
      if (ch === "'") quote = "none";
      else cur += ch;
      continue;
    }
    if (quote === "double") {
      if (ch === '"') {
        quote = "none";
      } else if (ch === "\\") {
        if (i + 1 >= s.length) return { error: "trailing backslash in command" };
        cur += s[++i];
      } else if (ch === "`" || (ch === "$" && s[i + 1] === "(")) {
        return { error: "command substitution is not allowed" };
      } else {
        cur += ch;
      }
      continue;
    }
    // Unquoted state
    if (/\s/.test(ch)) {
      if (inTok) {
        argv.push(cur);
        cur = "";
        inTok = false;
      }
      continue;
    }
    if (ch === "'") {
      quote = "single";
      inTok = true;
      continue;
    }
    if (ch === '"') {
      quote = "double";
      inTok = true;
      continue;
    }
    if (ch === "\\") {
      if (i + 1 >= s.length) return { error: "trailing backslash in command" };
      cur += s[++i];
      inTok = true;
      continue;
    }
    if (";|&<>`".includes(ch) || (ch === "$" && s[i + 1] === "(")) {
      return { error: `shell operator '${ch === "$" ? "$(" : ch}' is not allowed; run one bare loom-pi command` };
    }
    cur += ch;
    inTok = true;
  }
  if (quote !== "none") return { error: "unclosed quote in command" };
  if (inTok) argv.push(cur);
  return { argv };
}

/** Check one tool call from the orchestrator. Returns `{ block: true, reason }` to deny, or `undefined` to allow. */
export function checkOrchestratorTool(toolName: string, input: Record<string, unknown> | undefined): GuardDecision | undefined {
  if (READ_TOOLS.has(toolName)) {
    const target = String(input?.path ?? input?.pattern ?? "");
    if (CREDENTIAL_RE.test(target)) return { block: true, reason: `orchestrator may not read credential path: ${target}` };
    return undefined;
  }
  if (toolName !== "bash") {
    return { block: true, reason: `orchestrator may use only read, grep, find, ls and bare loom-pi via bash (got ${toolName})` };
  }
  const cmd = String(input?.command ?? "");
  if (CREDENTIAL_RE.test(cmd)) return { block: true, reason: "orchestrator may not reference credentials (hf-writer / HF_TOKEN)" };
  const parsed = parseSingleCommand(cmd);
  if ("error" in parsed) return { block: true, reason: `orchestrator bash denied: ${parsed.error}` };
  const [bin, sub, arg] = parsed.argv;
  if (bin !== "loom-pi") return { block: true, reason: `orchestrator may run only bare 'loom-pi' (got ${JSON.stringify(bin)})` };
  if (sub && ALLOWED_SUBS.has(sub)) return undefined;
  if (sub === "release" && arg === "dev") return undefined;
  if (sub === "release") return { block: true, reason: `orchestrator may only run 'loom-pi release dev', never 'loom-pi release ${arg ?? ""}'` };
  return { block: true, reason: `orchestrator may not run 'loom-pi ${sub ?? ""}' (allowed: tell, queue, status, events, approve, decline, release dev)` };
}
