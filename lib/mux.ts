/**
 * Typing one line into another agent's pane, under tmux or herdr (moving off tmux to herdr, 2026-12-05).
 *
 * A target `%N` is a tmux pane. Anything else is a herdr pane id (`w1:p2`) or a herdr agent name, on the herdr server
 * of $HERDR_SOCKET_PATH, else $HERDR_SESSION, else the default session. Neither backend types over a draft in the
 * input box; herdr also refuses a pane whose agent is blocked on a decision. An agent mid-turn (no input box while it
 * works) is not an error: pingAgent says busy, and the inbox reaches it on wake. ping's and pingAgent's errors come back
 * as values, never thrown; paneStatus and readPane throw.
 */
import { spawnSync } from "node:child_process";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

/** The editor box of a pi or Claude pane: the text between the last two rule lines (empty when nothing is typed). */
export function paneDraft(screen: string): string | undefined {
  const lines = screen.split("\n");
  const rules = lines.map((l, i) => (/^\s*─{10,}/.test(l) ? i : -1)).filter((i) => i >= 0);
  if (rules.length < 2) return undefined;
  const [a, b] = rules.slice(-2);
  return lines.slice(a + 1, b).map((l) => l.replace(/^\s*❯\s?/, "").trim()).join("").trim();
}

/**
 * A pi or Claude screen that is mid-turn (the test the orchestration monitor used on tmux screens). It also overrides
 * herdr's state: herdr 0.9.5 said idle while pi showed Working… (pilot, 2026-12-05); its OSC 7501 support is unreleased.
 */
const BUSY = /(?:Working|Thinking|Compacting)(?:…|\.\.\.)/;

/** A pi selector dialog waiting on a decision (its footer; seen on pi's "Trust project folder?" prompt). */
const DIALOG = /↑↓ navigate\s+enter select/;

export const isTmuxTarget = (target: string): boolean => /^%\d+$/.test(target);

/** A herdr pane id: `w1:p2`, and past nine `w5:pA` (herdr counts on in letters; seen live 2026-12-10). */
export const isHerdrPaneId = (target: string): boolean => /^w[0-9A-Za-z]+:p[0-9A-Za-z]+$/.test(target);

/** The herdr API socket, resolved as herdr does (src/config/io.rs config_dir, docs socket-api "Socket paths"). */
export function herdrSocket(env: NodeJS.ProcessEnv = process.env): string {
  if (env.HERDR_SOCKET_PATH) return env.HERDR_SOCKET_PATH;
  const dir = path.join(env.XDG_CONFIG_HOME || path.join(env.HOME || os.homedir(), ".config"), "herdr");
  return env.HERDR_SESSION ? path.join(dir, "sessions", env.HERDR_SESSION, "herdr.sock") : path.join(dir, "herdr.sock");
}

/** One request on herdr's socket (newline-delimited JSON); rejects with "herdr <method>: <code>: <message>". */
export function herdrCall(method: string, params: Record<string, unknown>, socket = herdrSocket(), timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const c = net.createConnection(socket);
    let buf = "";
    const end = (f: () => void) => {
      clearTimeout(timer);
      c.destroy();
      f();
    };
    const timer = setTimeout(() => end(() => reject(new Error(`herdr ${method}: no answer in ${timeoutMs} ms`))), timeoutMs);
    c.on("connect", () => c.write(`${JSON.stringify({ id: "loom", method, params })}\n`));
    c.on("data", (d) => {
      buf += d.toString("utf-8");
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      let r: any;
      try {
        r = JSON.parse(buf.slice(0, nl));
      } catch {
        return end(() => reject(new Error(`herdr ${method}: unreadable answer`)));
      }
      end(() => (r.error ? reject(new Error(`herdr ${method}: ${r.error.code}: ${r.error.message}`)) : resolve(r.result)));
    });
    c.on("error", (e) => end(() => reject(new Error(`herdr ${method}: ${e.message}`))));
  });
}

/**
 * A herdr pane id for a target: the id itself, or the pane of the live agent with that name (`herdr agent rename`),
 * else of the one agent of that kind (`agent`: "pi", "claude", or what a pane.report_agent said).
 */
async function herdrPane(target: string, socket: string): Promise<string> {
  if (isHerdrPaneId(target)) return target;
  const all = (await herdrCall("agent.list", {}, socket)).agents ?? [];
  const named = all.filter((a: any) => a.name === target);
  const hit = named.length ? named : all.filter((a: any) => a.agent === target);
  if (hit.length !== 1) throw new Error(`herdr: ${hit.length ? "several agents" : "no agent"} named ${target}`);
  return hit[0].pane_id;
}

/**
 * The label of the herdr workspace (a project: qwen4, ds41dual) holding the live agent named `name`, else the unnamed
 * agent in `pane` (a relaunched agent loses its name until it is renamed; a pane id goes stale when the pane moves).
 */
export async function herdrWorkspaceOf(name: string, pane?: string, socket = herdrSocket()): Promise<string | undefined> {
  const all = (await herdrCall("agent.list", {}, socket)).agents ?? [];
  const a = all.find((x: any) => x.name === name) ?? all.find((x: any) => pane && x.pane_id === pane && !x.name);
  if (!a) return undefined;
  return ((await herdrCall("workspace.list", {}, socket)).workspaces ?? []).find((w: any) => w.workspace_id === a.workspace_id)?.label;
}

export interface PingOpts {
  /** herdr socket (default herdrSocket()). */
  socket?: string;
  /** Pause between the text and Enter, so the input box takes the text as typed, not as a paste being submitted. */
  enterDelayMs?: number;
}

/** What a ping did: typed and sent, skipped because the agent is mid-turn (not an error), or refused (error). */
export interface PingResult {
  sent: boolean;
  /** The agent is working with no input box on screen: nothing typed; its inbox (`loom-pi tell`) reaches it on wake. */
  busy?: boolean;
  /** Why nothing was typed when that needs the caller: a draft, a blocking dialog, no input box, herdr failing. */
  error?: string;
}

const busyNote = (target: string) => `${target} is mid-turn (no input box while it works): not typed; loom-pi tell from its workspace reaches it when it wakes`;

async function herdrPing(target: string, text: string, o: PingOpts): Promise<PingResult> {
  const socket = o.socket ?? herdrSocket();
  try {
    const pane = await herdrPane(target, socket);
    const { pane: info } = await herdrCall("pane.get", { pane_id: pane }, socket);
    const { read } = await herdrCall("pane.read", { pane_id: pane, source: "visible" }, socket);
    const screen = read?.text ?? "";
    if (info?.agent_status === "blocked" || DIALOG.test(screen)) return { sent: false, error: `pane ${target} is blocked on a decision, not typing into it` };
    const draft = paneDraft(screen);
    // pi draws no input box mid-turn (24 "no input box" errors in overseer transcripts, 12-07..12-10): busy, not broken.
    if (draft === undefined && (BUSY.test(screen) || info?.agent_status === "working")) return { sent: false, busy: true };
    if (draft === undefined) return { sent: false, error: `pane ${target}: no input box found, not typing into it` };
    if (draft) return { sent: false, error: `pane ${target} has a draft (${draft.slice(0, 60)}), not typing over it` };
    await herdrCall("pane.send_text", { pane_id: pane, text }, socket);
    await new Promise((r) => setTimeout(r, o.enterDelayMs ?? 1000));
    await herdrCall("pane.send_keys", { pane_id: pane, keys: ["enter"] }, socket);
    return { sent: true };
  } catch (e) {
    return { sent: false, error: (e as Error).message };
  }
}

function tmuxPing(pane: string, text: string): PingResult {
  const cap = spawnSync("tmux", ["capture-pane", "-p", "-t", pane], { encoding: "utf-8" });
  if (cap.status !== 0) return { sent: false, error: `tmux capture-pane ${pane} failed: ${cap.stderr.trim()}` };
  if (DIALOG.test(cap.stdout)) return { sent: false, error: `pane ${pane} is blocked on a decision, not typing into it` };
  const draft = paneDraft(cap.stdout);
  if (draft === undefined && BUSY.test(cap.stdout)) return { sent: false, busy: true };
  if (draft === undefined) return { sent: false, error: `pane ${pane}: no input box found, not typing into it` };
  if (draft) return { sent: false, error: `pane ${pane} has a draft (${draft.slice(0, 60)}), not typing over it` };
  const a = spawnSync("tmux", ["send-keys", "-t", pane, "-l", text], { encoding: "utf-8" });
  if (a.status !== 0) return { sent: false, error: `tmux send-keys failed: ${a.stderr.trim()}` };
  spawnSync("sleep", ["1"]);
  spawnSync("tmux", ["send-keys", "-t", pane, "Enter"]);
  return { sent: true };
}

/** Type one line into an agent's input box and press Enter, unless it is mid-turn (busy) or that is refused (error). */
export async function pingAgent(target: string, text: string, o: PingOpts = {}): Promise<PingResult & { note?: string }> {
  const r = isTmuxTarget(target) ? tmuxPing(target, text) : await herdrPing(target, text, o);
  return r.busy ? { ...r, note: busyNote(target) } : r;
}

/** pingAgent for callers that only need "was it typed": an error string (busy included) when it was not done. */
export async function ping(target: string, text: string, o: PingOpts = {}): Promise<string | undefined> {
  const r = await pingAgent(target, text, o);
  return r.sent ? undefined : (r.error ?? r.note);
}

export type AgentState = "idle" | "working" | "blocked" | "done" | "unknown";

export interface PaneStatus {
  /** The pane id (`%N` or `w1:p2`). */
  pane: string;
  /** herdr's agent name, else its kind; under tmux, the pane title (pi and Claude set it, e.g. "π - dual-bench"). */
  agent?: string;
  state: AgentState;
  /** The input box's text ("" when empty); undefined when no input box is on screen or the agent is working. */
  draft?: string;
}


function tmux(args: string[]): string {
  const r = spawnSync("tmux", args, { encoding: "utf-8" });
  if (r.status !== 0) throw new Error(`tmux ${args[0]} ${args.at(-1)} failed: ${(r.stderr || "").trim()}`);
  return r.stdout;
}

/** The visible screen of a pane (its last `lines` lines when given). */
export async function readPane(target: string, lines?: number, o: PingOpts = {}): Promise<string> {
  let text: string;
  if (isTmuxTarget(target)) text = tmux(["capture-pane", "-p", "-t", target]);
  else {
    const socket = o.socket ?? herdrSocket();
    text = (await herdrCall("pane.read", { pane_id: await herdrPane(target, socket), source: "visible" }, socket)).read?.text ?? "";
  }
  return lines ? text.replace(/\n+$/, "").split("\n").slice(-lines).join("\n") : text;
}

/** Which agent a pane holds and whether it is busy: herdr's own state, or under tmux the title and the screen. */
export async function paneStatus(target: string, o: PingOpts = {}): Promise<PaneStatus> {
  if (isTmuxTarget(target)) {
    const screen = tmux(["capture-pane", "-p", "-t", target]);
    const title = tmux(["display-message", "-p", "-t", target, "#{pane_title}"]).trim();
    if (BUSY.test(screen)) return { pane: target, ...(title ? { agent: title } : {}), state: "working" };
    if (DIALOG.test(screen)) return { pane: target, ...(title ? { agent: title } : {}), state: "blocked" };
    const draft = paneDraft(screen);
    return { pane: target, ...(title ? { agent: title } : {}), state: draft === undefined ? "unknown" : "idle", draft };
  }
  const socket = o.socket ?? herdrSocket();
  const pane = await herdrPane(target, socket);
  const { agents } = await herdrCall("agent.list", {}, socket);
  const a = (agents ?? []).find((x: any) => x.pane_id === pane);
  const status = a?.agent_status ?? (await herdrCall("pane.get", { pane_id: pane }, socket)).pane?.agent_status;
  const { read } = await herdrCall("pane.read", { pane_id: pane, source: "visible" }, socket);
  const agent = a?.name || a?.agent;
  if (BUSY.test(read?.text ?? "")) return { pane, ...(agent ? { agent } : {}), state: "working" };
  if (DIALOG.test(read?.text ?? "")) return { pane, ...(agent ? { agent } : {}), state: "blocked" };
  const state: AgentState = ["idle", "working", "blocked", "done"].includes(status) ? status : "unknown";
  return { pane, ...(agent ? { agent } : {}), state, draft: paneDraft(read?.text ?? "") };
}

// ---- Overseer verbs (loom-pi pane list|close|rename|move|keys|answer): herdr only, one target syntax (name | pane id).

/** herdr's rule for agent names (herdr --skill): lowercase, unique among live agents. */
export const AGENT_NAME = /^[a-z][a-z0-9_-]{0,31}$/;

/** Live agents, workspaces and tabs, for loom-pi pane list and the agent registry (lib/agents.ts). */
export async function herdrView(o: PingOpts = {}): Promise<{ agents: any[]; workspaces: any[]; tabs: any[] }> {
  const socket = o.socket ?? herdrSocket();
  const [a, w, t] = await Promise.all([herdrCall("agent.list", {}, socket), herdrCall("workspace.list", {}, socket), herdrCall("tab.list", {}, socket)]);
  return { agents: a.agents ?? [], workspaces: w.workspaces ?? [], tabs: t.tabs ?? [] };
}

/** Close an agent's pane (its tab goes with its last pane). Returns the pane id. */
export async function closePane(target: string, o: PingOpts = {}): Promise<string> {
  const socket = o.socket ?? herdrSocket();
  const pane = await herdrPane(target, socket);
  await herdrCall("pane.close", { pane_id: pane }, socket);
  return pane;
}

/** Name the agent in a pane and label its tab the same, when the tab holds only that pane. Returns the pane id. */
export async function renameAgent(target: string, name: string, o: PingOpts = {}): Promise<string> {
  if (!AGENT_NAME.test(name)) throw new Error(`agent name must match [a-z][a-z0-9_-]{0,31} (herdr's rule): ${name}`);
  const socket = o.socket ?? herdrSocket();
  const pane = await herdrPane(target, socket);
  await herdrCall("agent.rename", { target: pane, name }, socket);
  const { pane: info } = await herdrCall("pane.get", { pane_id: pane }, socket);
  const tab = ((await herdrCall("tab.list", {}, socket)).tabs ?? []).find((t: any) => t.tab_id === info?.tab_id);
  if (tab && tab.pane_count === 1 && tab.label !== name) await herdrCall("tab.rename", { tab_id: tab.tab_id, label: name }, socket);
  return pane;
}

/**
 * Move an agent's pane into its own tab of the workspace labelled (or with id) `workspace`, a new workspace when none
 * is, then make sure it still has its name (a move left tabs labelled 5, 1, 2 and an agent unnamed, 12-09/12-10).
 */
export async function movePane(target: string, workspace: string, o: PingOpts = {}): Promise<{ pane: string; workspace: string; created: boolean }> {
  const socket = o.socket ?? herdrSocket();
  const pane = await herdrPane(target, socket);
  const agents = (await herdrCall("agent.list", {}, socket)).agents ?? [];
  const name: string | undefined = agents.find((a: any) => a.pane_id === pane)?.name ?? undefined;
  const all = (await herdrCall("workspace.list", {}, socket)).workspaces ?? [];
  const ws = all.find((w: any) => w.label === workspace) ?? all.find((w: any) => w.workspace_id === workspace);
  const destination = ws ? { type: "new_tab", workspace_id: ws.workspace_id, ...(name ? { label: name } : {}) } : { type: "new_workspace", label: workspace, ...(name ? { tab_label: name } : {}) };
  const { move_result: r } = await herdrCall("pane.move", { pane_id: pane, destination, focus: false }, socket);
  const moved: string = r?.pane?.pane_id ?? pane;
  if (name) {
    const after = ((await herdrCall("agent.list", {}, socket)).agents ?? []).find((a: any) => a.pane_id === moved);
    if (after?.name !== name) await herdrCall("agent.rename", { target: moved, name }, socket);
  }
  return { pane: moved, workspace: ws?.label ?? workspace, created: !ws };
}

const TMUX_KEYS: Record<string, string> = { Enter: "enter", "C-m": "enter", Escape: "esc", Esc: "esc", "C-[": "esc", Tab: "tab", BSpace: "backspace", BackSpace: "backspace", Space: "space", Up: "up", Down: "down", Left: "left", Right: "right", Home: "home", End: "end", PageUp: "pageup", PPage: "pageup", PageDown: "pagedown", NPage: "pagedown", DC: "delete", Delete: "delete", IC: "insert" };

/** tmux key spellings in herdr's (C-x -> ctrl+x, M-x -> alt+x, Enter -> enter, Escape -> esc); others unchanged. */
export function herdrKeys(keys: string[]): string[] {
  return keys.map((k) => {
    if (Object.hasOwn(TMUX_KEYS, k)) return TMUX_KEYS[k];
    const m = /^([CMS])-(.+)$/.exec(k);
    if (m) return `${{ C: "ctrl", M: "alt", S: "shift" }[m[1]]}+${m[2].length === 1 ? m[2].toLowerCase() : herdrKeys([m[2]])[0]}`;
    return k;
  });
}

/** Press keys in an agent's pane (tmux spellings accepted). Returns the pane id and the keys sent. */
export async function sendKeys(target: string, keys: string[], o: PingOpts = {}): Promise<{ pane: string; keys: string[] }> {
  const socket = o.socket ?? herdrSocket();
  const pane = await herdrPane(target, socket);
  const k = herdrKeys(keys);
  await herdrCall("pane.send_keys", { pane_id: pane, keys: k }, socket);
  return { pane, keys: k };
}

/**
 * The options of the select dialog on a pi or Claude screen and where its cursor is: the lines lined up with the
 * cursor line (pi `→ Trust`, Claude `❯ 1. Yes`). Undefined when no dialog with two or more options is on screen.
 */
export function dialogOptions(screen: string): { options: string[]; cursor: number } | undefined {
  const lines = screen.split("\n");
  let ci = -1;
  let m: RegExpExecArray | null = null;
  for (let i = lines.length - 1; i >= 0 && ci < 0; i--) if ((m = /^(\s*)[→❯›]( +)\S/.exec(lines[i]))) ci = i;
  if (ci < 0 || !m) return undefined;
  const col = m[1].length + 1 + m[2].length;
  const isOption = (l: string) => l.length > col && /^\s*$/.test(l.slice(0, col)) && /\S/.test(l[col]) && !/^[─↑]/.test(l.slice(col));
  // A wrapped option or its description sits deeper: skipped, it neither counts nor ends the list.
  const deeper = (l: string) => /^\s*$/.test(l.slice(0, col + 1)) && /\S/.test(l);
  const text = (l: string) => l.trim().replace(/^[→❯›]\s*/, "").replace(/^\d+\.\s+/, "");
  const up: string[] = [];
  for (let i = ci - 1; i >= 0; i--) {
    if (isOption(lines[i])) up.unshift(text(lines[i]));
    else if (!deeper(lines[i])) break;
  }
  const down: string[] = [];
  for (let i = ci + 1; i < lines.length; i++) {
    if (isOption(lines[i])) down.push(text(lines[i]));
    else if (!deeper(lines[i])) break;
  }
  const options = [...up, text(lines[ci]), ...down];
  return options.length >= 2 ? { options, cursor: up.length } : undefined;
}

const YES = /^(yes|trust|allow|accept|approve|ok|confirm|continue|proceed)\b/i;
const NO = /^(no|don'?t|do not|deny|reject|decline)\b/i;

/** The keys that answer the dialog on `screen` yes, no or esc (cursor to the first matching option, then enter). */
export function dialogKeys(screen: string, choice: "yes" | "no" | "esc"): { keys: string[]; option: string } {
  const d = dialogOptions(screen);
  if (!d) throw new Error("no select dialog on screen (loom-pi pane read TARGET shows what is there)");
  if (choice === "esc") return { keys: ["esc"], option: "esc" };
  const i = d.options.findIndex((t) => (choice === "yes" ? YES : NO).test(t));
  if (i < 0) throw new Error(`no ${choice} option in the dialog (${d.options.join(" | ")}); use loom-pi pane keys TARGET down enter`);
  const delta = i - d.cursor;
  return { keys: [...Array(Math.abs(delta)).fill(delta > 0 ? "down" : "up"), "enter"], option: d.options[i] };
}

/** Answer the select dialog in an agent's pane. Returns the pane, the option chosen ("esc" for esc) and the keys sent. */
export async function answerDialog(target: string, choice: "yes" | "no" | "esc", o: PingOpts = {}): Promise<{ pane: string; option: string; keys: string[] }> {
  const socket = o.socket ?? herdrSocket();
  const pane = await herdrPane(target, socket);
  const screen = (await herdrCall("pane.read", { pane_id: pane, source: "visible" }, socket)).read?.text ?? "";
  const r = dialogKeys(screen, choice);
  await herdrCall("pane.send_keys", { pane_id: pane, keys: r.keys }, socket);
  return { pane, ...r };
}
