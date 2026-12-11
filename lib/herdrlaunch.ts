/**
 * Start a loom-pi agent in herdr, named (docs/terminal-mux.md, "Move agents into herdr"): `loom-pi pane new NAME DIR`.
 *
 * A tab named NAME in the herdr workspace LABEL (created when missing), started in DIR with LOOM_MAIL_ROLE=NAME (mail
 * finds the agent by name; herdr pane ids change when a pane moves) and LOOM_MAIL_PROJECT=LABEL (its mail stays in
 * the project), runs `loom-pi DIR`; once herdr detects the agent in the pane it gets the name, so
 * `loom-pi pane state|ping|wait NAME` and `herdr agent wait NAME` reach it.
 * pi's project-trust prompt comes before pi loads extensions, where herdr reports the pane idle: the workspace is
 * trusted first, unless the user already decided for it or a folder above it. Claude Code's folder-trust dialog blocked
 * `--kind claude` with agent_not_ready (12-08, 12-10): the folder is trusted in ~/.claude.json first, the same way.
 * pi gets its model and thinking from the workspace's loom-distro.json unless given (without --model it started on
 * pi's global default, gpt-6.1-sol, 3-5 times in 12-08..12-10).
 */

import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

/** Runs `herdr ARGS` and returns its parsed `result`; throws with herdr's message otherwise. */
export type Herdr = (args: string[]) => any;

export const herdrCli: Herdr = (args) => {
  const r = spawnSync("herdr", args, { encoding: "utf-8" });
  // Some commands (pane run) print nothing when they succeed.
  if (r.status === 0 && !r.stdout.trim()) return {};
  let out: any;
  try {
    out = JSON.parse(r.stdout);
  } catch {
    throw new Error(`herdr ${args.slice(0, 2).join(" ")} failed: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
  }
  if (out.error) throw new Error(`herdr ${args.slice(0, 2).join(" ")}: ${out.error.message ?? JSON.stringify(out.error)}`);
  return out.result;
};

/** Trust `dir` in pi's trust file unless a decision exists for it or a folder above it. Returns whether it wrote. */
export function ensureTrusted(trustFile: string, dir: string): boolean {
  let data: Record<string, boolean> = {};
  try {
    data = JSON.parse(fs.readFileSync(trustFile, "utf-8"));
  } catch {
    // no trust file yet
  }
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    if (data[d] === true || data[d] === false) return false;
    if (path.dirname(d) === d) break;
  }
  data[path.resolve(dir)] = true;
  fs.mkdirSync(path.dirname(trustFile), { recursive: true });
  fs.writeFileSync(trustFile, `${JSON.stringify(data, null, 2)}\n`);
  return true;
}

/**
 * Trust `dir` for Claude Code (~/.claude.json projects[dir].hasTrustDialogAccepted, as Claude records the dialog's
 * answer) unless it or a folder above it is trusted. Only an existing file is changed (no file: Claude has not been set
 * up, and its first run asks more than trust), written whole through a rename. Returns whether it wrote.
 */
export function ensureClaudeTrusted(claudeJson: string, dir: string): boolean {
  let data: any;
  try {
    data = JSON.parse(fs.readFileSync(claudeJson, "utf-8"));
  } catch {
    return false;
  }
  const projects = (data.projects ??= {});
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    // false is Claude's default for a folder it has seen, not a refusal: a refused dialog exits Claude unrecorded.
    if (projects[d]?.hasTrustDialogAccepted === true) return false;
    if (path.dirname(d) === d) break;
  }
  projects[path.resolve(dir)] = { ...(projects[path.resolve(dir)] ?? {}), hasTrustDialogAccepted: true };
  const tmp = `${claudeJson}.loom-${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: fs.statSync(claudeJson).mode & 0o777 });
  fs.renameSync(tmp, claudeJson);
  return true;
}

const flagIn = (args: string[], ...flags: string[]) => args.some((a) => flags.includes(a) || flags.some((f) => f.startsWith("--") && a.startsWith(`${f}=`)));

/**
 * The arguments a new agent starts with. pi: `--model piModel` and `--thinking thinking` from the workspace's
 * loom-distro.json unless given; throws when no model is given or configured (pi would start on its global default).
 * Claude: a fresh `--session-id` unless a session is named, so relaunch --resume finds this session even when several
 * overseers share a folder.
 */
export function agentArgs(o: { kind: "loom-pi" | "claude"; args?: string[]; piModel?: string; thinking?: string; dir: string; uuid?: () => string }): { args: string[]; sessionId?: string } {
  const args = [...(o.args ?? [])];
  if (o.kind === "claude") {
    if (flagIn(args, "--session-id", "--resume", "-r", "--continue", "-c")) return { args };
    const sessionId = (o.uuid ?? randomUUID)();
    return { args: ["--session-id", sessionId, ...args], sessionId };
  }
  if (!flagIn(args, "--model")) {
    if (!o.piModel?.includes("/")) throw new Error(`no model for pi in ${o.dir}: set piModel (provider/id) in its loom-distro.json${o.piModel ? ` (it is ${JSON.stringify(o.piModel)}, not provider/id)` : ""}, or pass -- --model provider/id`);
    args.unshift("--model", o.piModel);
  }
  const i = args.findIndex((a) => a === "--model" || a.startsWith("--model="));
  const model = args[i] === "--model" ? (args[i + 1] ?? "") : args[i].slice("--model=".length);
  // pi takes the level as a model suffix too (provider/id:high): that one is kept.
  if (o.thinking && !flagIn(args, "--thinking") && !/:\w+$/.test(model)) args.push("--thinking", o.thinking);
  return { args };
}

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Open the tab and start the agent; returns its pane id. kind "loom-pi" (default): `loomPi DIR -- piArgs`, named once
 * herdr sees it (nameAgent). kind "claude": herdr starts Claude Code in the tab with `piArgs` as its arguments and
 * names it itself (`herdr agent start --kind claude`), e.g. a project's overseer beside its agents.
 */
export function startInHerdr(o: { name: string; dir: string; label: string; workspaceId?: string; loomPi: string; piArgs?: string[]; kind?: "loom-pi" | "claude"; env?: Record<string, string>; herdr?: Herdr }): { pane: string; workspace: string; label: string; created: boolean; named: boolean } {
  const herdr = o.herdr ?? herdrCli;
  // herdr's own rule for agent names (herdr --skill): lowercase, unique among live agents.
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(o.name)) throw new Error(`agent name must match [a-z][a-z0-9_-]{0,31} (herdr's rule): ${o.name}`);
  if ((herdr(["agent", "list"]).agents ?? []).some((a: any) => a.name === o.name)) throw new Error(`herdr already has an agent named ${o.name}`);
  const all = herdr(["workspace", "list"]).workspaces ?? [];
  // The caller's own workspace when it gave its id ($HERDR_WORKSPACE_ID); labels need not be unique.
  const ws = o.workspaceId ? all.find((w: any) => w.workspace_id === o.workspaceId) : all.find((w: any) => w.label === o.label);
  if (o.workspaceId && !ws) throw new Error(`no herdr workspace ${o.workspaceId}`);
  const label: string = ws?.label ?? o.label;
  const env = ["--env", `LOOM_MAIL_ROLE=${o.name}`, "--env", `LOOM_MAIL_PROJECT=${label}`, ...Object.entries(o.env ?? {}).flatMap(([k, v]) => ["--env", `${k}=${v}`])];
  let pane: string;
  let workspace: string;
  if (ws) {
    const r = herdr(["tab", "create", "--workspace", ws.workspace_id, "--cwd", o.dir, "--label", o.name, ...env, "--no-focus"]);
    pane = r.root_pane.pane_id;
    workspace = ws.workspace_id;
  } else {
    const r = herdr(["workspace", "create", "--label", label, "--cwd", o.dir, ...env, "--no-focus"]);
    pane = r.root_pane.pane_id;
    workspace = r.workspace.workspace_id;
    herdr(["tab", "rename", r.tab.tab_id, o.name]);
  }
  if (o.kind === "claude") {
    herdr(["agent", "start", o.name, "--kind", "claude", "--pane", pane, "--timeout", "120000", ...(o.piArgs?.length ? ["--", ...o.piArgs] : [])]);
    return { pane, workspace, label, created: !ws, named: true };
  }
  const cmd = [sq(o.loomPi), sq(o.dir), ...(o.piArgs?.length ? ["--", ...o.piArgs.map(sq)] : [])].join(" ");
  herdr(["pane", "run", pane, cmd]);
  return { pane, workspace, label, created: !ws, named: false };
}

/** Name the agent once herdr has detected it in `pane`; false when it did not appear within `timeoutMs`. */
export async function nameAgent(o: { pane: string; name: string; timeoutMs?: number; herdr?: Herdr; sleep?: (ms: number) => Promise<void> }): Promise<boolean> {
  const herdr = o.herdr ?? herdrCli;
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (const t0 = Date.now(); Date.now() - t0 < (o.timeoutMs ?? 90_000); await sleep(1000)) {
    if ((herdr(["agent", "list"]).agents ?? []).some((a: any) => a.pane_id === o.pane)) {
      herdr(["agent", "rename", o.pane, o.name]);
      return true;
    }
  }
  return false;
}

/**
 * A token count as Claude Code reads CLAUDE_CODE_AUTO_COMPACT_WINDOW: digits, or with a k or M suffix (200k, 1M).
 * 0 or "off": not set. Claude Code 2.1.308 accepts 100k to 1M (below 100k it uses 100k, above 1M it warns and ignores
 * it), so values outside are refused here.
 */
export function compactWindow(v: string | number): number {
  const m = /^\s*(\d+(?:\.\d+)?)\s*([kKmM]?)\s*$/.exec(String(v));
  if (String(v).trim() === "off" || (m && Number(m[1]) === 0)) return 0;
  if (!m) throw new Error(`compact window ${JSON.stringify(v)}: a token count such as 200000 or 200k (0 or off: not set)`);
  const n = Math.round(Number(m[1]) * (m[2] === "" ? 1 : m[2].toLowerCase() === "k" ? 1000 : 1_000_000));
  if (n < 100_000 || n > 1_000_000) throw new Error(`compact window ${n}: Claude Code takes 100000 to 1000000 tokens (0 or off: not set)`);
  return n;
}

/**
 * The environment a Claude agent starts with (`loom-pi pane new --kind claude`): its auto-compact window
 * (--compact-window, else claudeAgent.autoCompactWindow, else 200000) and the state files its SessionStart hook prints
 * (--state, lib/overseerstate.ts), when given.
 */
export function claudeEnv(o: { flag?: string; configured?: number; state?: string[]; dir: string }): Record<string, string> {
  const n = compactWindow(o.flag ?? o.configured ?? 200_000);
  return {
    ...(n ? { CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(n) } : {}),
    ...(o.state?.length ? { LOOM_OVERSEER_STATE: o.state.map((f) => path.resolve(o.dir, f)).join(":") } : {}),
  };
}
