/**
 * Start a loom-pi agent in herdr, named (docs/terminal-mux.md, "Move agents into herdr"): `loom-pi pane new NAME DIR`.
 *
 * A tab named NAME in the herdr workspace LABEL (created when missing), started in DIR with LOOM_MAIL_ROLE=NAME (mail
 * finds the agent by name; herdr pane ids change when a pane moves) and LOOM_MAIL_PROJECT=LABEL (its mail stays in
 * the project), runs `loom-pi DIR`; once herdr detects the agent in the pane it gets the name, so
 * `loom-pi pane state|ping|wait NAME` and `herdr agent wait NAME` reach it.
 * pi's project-trust prompt comes before pi loads extensions, where herdr reports the pane idle: the workspace is
 * trusted first, unless the user already decided for it or a folder above it.
 */

import { spawnSync } from "node:child_process";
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

const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/**
 * Open the tab and start the agent; returns its pane id. kind "loom-pi" (default): `loomPi DIR -- piArgs`, named once
 * herdr sees it (nameAgent). kind "claude": herdr starts Claude Code in the tab with `piArgs` as its arguments and
 * names it itself (`herdr agent start --kind claude`), e.g. a project's overseer beside its agents.
 */
export function startInHerdr(o: { name: string; dir: string; label: string; loomPi: string; piArgs?: string[]; kind?: "loom-pi" | "claude"; herdr?: Herdr }): { pane: string; workspace: string; created: boolean; named: boolean } {
  const herdr = o.herdr ?? herdrCli;
  // herdr's own rule for agent names (herdr --skill): lowercase, unique among live agents.
  if (!/^[a-z][a-z0-9_-]{0,31}$/.test(o.name)) throw new Error(`agent name must match [a-z][a-z0-9_-]{0,31} (herdr's rule): ${o.name}`);
  if ((herdr(["agent", "list"]).agents ?? []).some((a: any) => a.name === o.name)) throw new Error(`herdr already has an agent named ${o.name}`);
  const env = ["--env", `LOOM_MAIL_ROLE=${o.name}`, "--env", `LOOM_MAIL_PROJECT=${o.label}`];
  const ws = (herdr(["workspace", "list"]).workspaces ?? []).find((w: any) => w.label === o.label);
  let pane: string;
  let workspace: string;
  if (ws) {
    const r = herdr(["tab", "create", "--workspace", ws.workspace_id, "--cwd", o.dir, "--label", o.name, ...env, "--no-focus"]);
    pane = r.root_pane.pane_id;
    workspace = ws.workspace_id;
  } else {
    const r = herdr(["workspace", "create", "--label", o.label, "--cwd", o.dir, ...env, "--no-focus"]);
    pane = r.root_pane.pane_id;
    workspace = r.workspace.workspace_id;
    herdr(["tab", "rename", r.tab.tab_id, o.name]);
  }
  if (o.kind === "claude") {
    herdr(["agent", "start", o.name, "--kind", "claude", "--pane", pane, "--timeout", "120000", ...(o.piArgs?.length ? ["--", ...o.piArgs] : [])]);
    return { pane, workspace, created: !ws, named: true };
  }
  const cmd = [sq(o.loomPi), sq(o.dir), ...(o.piArgs?.length ? ["--", ...o.piArgs.map(sq)] : [])].join(" ");
  herdr(["pane", "run", pane, cmd]);
  return { pane, workspace, created: !ws, named: false };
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
