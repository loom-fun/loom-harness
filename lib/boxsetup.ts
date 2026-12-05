// loom-pi box-setup BOX (multi-workspace, 2026-11-26): prepare this workspace's subtree on a box. Creates the mapped
// workspace directory, ships and verifies the workspace inputs of the box's commands (lib/boxpreflight.ts
// verifyBoxInputs), and checks that the model files cfg.json names (*.gguf) exist at their mapped paths there; for
// missing ones it prints how to get them there (tens of GB: it does not copy them itself): from another box that has
// them, over the lab LAN, else downloaded on the box itself. Never from this machine: its home network has a monthly
// data cap (user, 2026-11-26), and the boxes reach huggingface.co directly.
import * as fs from "node:fs";
import * as path from "node:path";
import { boxConfig, findBox, mapPaths } from "./box.ts";
import { verifyBoxInputs } from "./boxpreflight.ts";
import type { LoomConfig } from "./config.ts";
import type { Runner } from "./exec.ts";
import { readState } from "./state.ts";

/** Absolute *.gguf paths named anywhere in a JSON document. */
export function modelFiles(doc: unknown): string[] {
  const out = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string" && v.startsWith("/") && /\.gguf$/i.test(v)) out.add(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(doc);
  return [...out].sort();
}

const sq = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;

/** `ssh [-J JUMP] HOST` for a box, as a user would type it. */
const sshCmd = (b: { host: string; sshArgs: string[] }) => `ssh ${b.sshArgs.includes("-J") ? `-J ${b.sshArgs[b.sshArgs.indexOf("-J") + 1]} ` : ""}${b.host}`;

/**
 * How a model file missing on BOX gets there without passing through this machine: copied from another box that has
 * it (box to box on the lab LAN), else downloaded on the box from its source.
 */
async function howToGet(local: LoomConfig, box: { name: string; host: string; sshArgs: string[]; sshBin: string; pathMap: Record<string, string> }, file: string, remote: string, run: Runner): Promise<string> {
  for (const other of local.boxes.filter((b) => b.name !== box.name)) {
    const there = mapPaths(file, other.pathMap);
    if (there === file) continue;
    const t = await run(other.sshBin, [...other.sshArgs, other.host, `test -e ${sq(there)} && echo present`], { timeoutMs: 60_000 });
    if (t.stdout.includes("present"))
      return `copy it from ${other.name} (box to box, on the lab LAN): ${sshCmd(box)} mkdir -p ${sq(path.posix.dirname(remote))} && ${sshCmd(other)} rsync -aP ${sq(there)} ${box.host}:${sq(remote)}`;
  }
  return `download it on ${box.name} itself (it reaches huggingface.co; never through this machine: data cap): ${sshCmd(box)} 'mkdir -p ${path.posix.dirname(remote)} && cd ${path.posix.dirname(remote)} && hf download REPO ${path.posix.basename(remote)} --local-dir .'`;
}

export async function boxSetup(local: LoomConfig, name: string, run: Runner): Promise<{ ok: boolean; lines: string[] }> {
  const box = findBox(local, name);
  const cfg = boxConfig(local, box);
  const ssh = (cmd: string) => run(box.sshBin, [...box.sshArgs, box.host, cmd], { timeoutMs: 120_000 });
  const lines: string[] = [];
  const remoteWs = mapPaths(local.workspace, box.pathMap);
  const mk = await ssh(`mkdir -p ${sq(remoteWs)} && echo ok`);
  lines.push(mk.code === 0 ? `workspace on ${name}: ${remoteWs}` : `cannot create ${remoteWs} on ${name}: ${mk.stderr.trim().slice(0, 200)}`);
  if (mk.code !== 0) return { ok: false, lines };
  const champ = readState(local.stateDir).champion;
  const vars = { pkg: champ?.pkg ?? "", label: champ?.label ?? "", workspace: local.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir };
  const inputs = await verifyBoxInputs(cfg, name, vars, run);
  lines.push(inputs.detail || "no workspace inputs named by the box's commands");
  let ok = inputs.ok;
  const cfgJson = path.join(local.workspace, "cfg.json");
  const models = fs.existsSync(cfgJson) ? modelFiles(JSON.parse(fs.readFileSync(cfgJson, "utf-8"))) : [];
  for (const m of models) {
    const remote = mapPaths(m, box.pathMap);
    if (remote === m) {
      ok = false;
      lines.push(`model ${m}: no pathMap entry maps it to the box (add one under boxes[${name}].pathMap)`);
      continue;
    }
    const t = await ssh(`test -e ${sq(remote)} && echo present`);
    if (t.stdout.includes("present")) lines.push(`model present on ${name}: ${remote}`);
    else {
      ok = false;
      lines.push(`model MISSING on ${name}: ${remote}\n    ${await howToGet(local, box, m, remote, run)}`);
    }
  }
  return { ok, lines };
}
