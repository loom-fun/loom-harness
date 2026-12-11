/**
 * Who the overseers' agents are, kept outside herdr: herdr names live only as long as the agent process (after the
 * 12-08 OOM all 14 agents came back unnamed; a pane move lost names), so `loom-pi pane new` records each agent here
 * (~/.cache/loom-harness/agents.json) and `loom-pi pane list|relaunch|restore` read it.
 *
 * The file is a memory, never the truth: every read is reconciled against herdr's agent.list, and relaunch or restore
 * never starts an agent that is live, by name or as the unnamed agent of the same kind in the same folder (which is
 * renamed instead).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export type AgentKind = "loom-pi" | "claude";

export interface AgentEntry {
  name: string;
  kind: AgentKind;
  /** The herdr workspace label (the project: qwen4, ds41dual), last seen or launched into. */
  project: string;
  dir: string;
  /** The agent's arguments (pi: --model/--thinking; claude: its flags), without session flags. */
  args: string[];
  env: Record<string, string>;
  /** The agent's last session id when known (Claude: the --session-id it was started with, or herdr's report). */
  sessionId?: string;
  /** The pane it was last seen in. */
  pane?: string;
  /** When it was last seen live (ISO). */
  seenAt?: string;
}

/** A live herdr agent (agent.list), the fields used here. */
export interface LiveAgent {
  name?: string | null;
  agent?: string | null;
  pane_id: string;
  tab_id?: string;
  workspace_id?: string;
  cwd?: string | null;
  agent_status?: string;
  agent_session?: { value?: string } | null;
}

export interface HerdrView {
  agents: LiveAgent[];
  workspaces: Array<{ workspace_id: string; label: string }>;
  tabs: Array<{ tab_id: string; label: string; workspace_id?: string }>;
}

export function registryFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.LOOM_AGENTS_FILE || path.join(env.XDG_CACHE_HOME || path.join(env.HOME || os.homedir(), ".cache"), "loom-harness", "agents.json");
}

export function readRegistry(file: string): AgentEntry[] {
  try {
    const d = JSON.parse(fs.readFileSync(file, "utf-8"));
    return Array.isArray(d.agents) ? d.agents.filter((a: any) => a && typeof a.name === "string") : [];
  } catch {
    return [];
  }
}

export function writeRegistry(file: string, entries: AgentEntry[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify({ agents: [...entries].sort((a, b) => a.name.localeCompare(b.name)) }, null, 2)}\n`);
  fs.renameSync(tmp, file);
}

/** Add or replace the entry for `e.name`. */
export function recordAgent(file: string, e: AgentEntry): void {
  writeRegistry(file, [...readRegistry(file).filter((x) => x.name !== e.name), e]);
}

/** Drop the entry for `name` (a deliberate close: restore must not bring it back). Returns whether one was there. */
export function forgetAgent(file: string, name: string): boolean {
  const all = readRegistry(file);
  const rest = all.filter((x) => x.name !== name);
  if (rest.length !== all.length) writeRegistry(file, rest);
  return rest.length !== all.length;
}

/** herdr's agent kind for a registry kind (loom-pi runs pi). */
export const herdrKind = (k: AgentKind): string => (k === "loom-pi" ? "pi" : "claude");

const label = (v: HerdrView, workspaceId?: string) => v.workspaces.find((w) => w.workspace_id === workspaceId)?.label;

/**
 * The registry brought up to date with what herdr shows: a live agent's pane, project and session id are taken from
 * herdr. Entries that are not live stay (restore needs them). Written back when anything changed.
 */
export function reconcile(file: string, v: HerdrView, now = new Date()): AgentEntry[] {
  const before = readRegistry(file);
  const after = before.map((e) => {
    const a = v.agents.find((x) => x.name === e.name);
    if (!a) return e;
    const session = a.agent_session?.value;
    return { ...e, pane: a.pane_id, project: label(v, a.workspace_id) ?? e.project, ...(session ? { sessionId: session } : {}), seenAt: now.toISOString() };
  });
  if (JSON.stringify(after) !== JSON.stringify(before)) writeRegistry(file, after);
  return after;
}

export interface AgentRow {
  name: string;
  project: string;
  pane: string;
  /** herdr's state, or "gone" for a recorded agent that is not live (relaunch NAME brings it back). */
  state: string;
  cwd: string;
  kind: string;
}

/** One row per live agent (named or not) and per recorded agent that is not live; PROJECT filters by workspace label. */
export function agentRows(entries: AgentEntry[], v: HerdrView, project?: string): AgentRow[] {
  const rows: AgentRow[] = v.agents.map((a) => ({ name: a.name || "(unnamed)", project: label(v, a.workspace_id) ?? a.workspace_id ?? "?", pane: a.pane_id, state: a.agent_status ?? "unknown", cwd: a.cwd ?? "", kind: a.agent ?? "?" }));
  for (const e of entries) if (!v.agents.some((a) => a.name === e.name)) rows.push({ name: e.name, project: e.project, pane: "-", state: "gone", cwd: e.dir, kind: herdrKind(e.kind) });
  return rows.filter((r) => !project || r.project === project).sort((a, b) => a.project.localeCompare(b.project) || a.name.localeCompare(b.name));
}

export type RelaunchPlan = { action: "live"; pane: string } | { action: "adopt"; pane: string } | { action: "ambiguous"; panes: string[] } | { action: "start" };

/**
 * What relaunch or restore does for a recorded agent: nothing when it is live by name; rename the unnamed live agent of
 * its kind in its folder (herdr restored the process but not the name), choosing by tab label when several are; start
 * it only when none is.
 */
export function relaunchPlan(e: AgentEntry, v: HerdrView): RelaunchPlan {
  const named = v.agents.find((a) => a.name === e.name);
  if (named) return { action: "live", pane: named.pane_id };
  let hit = v.agents.filter((a) => !a.name && a.agent === herdrKind(e.kind) && a.cwd && path.resolve(a.cwd) === path.resolve(e.dir));
  if (hit.length > 1) {
    const byTab = hit.filter((a) => v.tabs.find((t) => t.tab_id === a.tab_id)?.label === e.name);
    if (byTab.length) hit = byTab;
  }
  if (hit.length === 1) return { action: "adopt", pane: hit[0].pane_id };
  return hit.length ? { action: "ambiguous", panes: hit.map((a) => a.pane_id) } : { action: "start" };
}

const SESSION_FLAGS = new Set(["--session-id", "--resume", "-r", "--session", "--fork"]);

/** The arguments for starting a recorded agent again: its own, less any session flags, plus a resume when asked. */
export function relaunchArgs(e: AgentEntry, resume: boolean): string[] {
  const args: string[] = [];
  for (let i = 0; i < e.args.length; i++) {
    const a = e.args[i];
    if (SESSION_FLAGS.has(a)) i++;
    else if (a === "--continue" || a === "-c" || [...SESSION_FLAGS].some((f) => f.startsWith("--") && a.startsWith(`${f}=`))) continue;
    else args.push(a);
  }
  if (!resume) return args;
  // pi lanes each have their own folder: its latest session there is the one. Claude overseers share ~/Projects/loom,
  // so a Claude agent resumes by id when it is known.
  if (e.kind === "claude" && e.sessionId) return ["--resume", e.sessionId, ...args];
  return [...args, "--continue"];
}
