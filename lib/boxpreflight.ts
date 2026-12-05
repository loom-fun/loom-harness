/**
 * Box preflight (commands.boxPreflight): before a box runner takes its first trial, check that the box can do what a
 * winning trial will need there, e.g. build a P01_HOOKS readback package for the self-consistency gate. Four wins were
 * lost to the box's environment after passing perf and every guard (t53, t60, t64: the trial tree was not shipped;
 * t65: loom-kb missing on the box). The command runs on the box through box-exec (lib/box.ts boxConfig), on the
 * champion: {src} is the champion's source (exported here, shipped there), {pkg} its package, {out} a scratch
 * directory (created there). A failure raises an "infra" event and the runner takes no trial on that box.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { inputContent, workspaceInputs } from "./box.ts";
import { HARNESS_ROOT, type LoomConfig, fillTemplate } from "./config.ts";
import { emitEvent } from "./events.ts";
import type { Runner } from "./exec.ts";
import { tailText } from "./exec.ts";
import type { Git } from "./git.ts";
import { commandEnv, shell } from "./platform.ts";
import { readState } from "./state.ts";
import { gpuStatus } from "./gpulock.ts";

export interface PreflightResult {
  ok: boolean;
  /** Why it did not run (nothing configured, no champion yet): not a failure. */
  skipped?: string;
  detail?: string;
}

/** Run commands.boxPreflight (already wrapped for the box by boxConfig) for box `box`. */
export async function runBoxPreflight(cfg: LoomConfig, box: string, git: Git, run: Runner, timeoutMs = 30 * 60_000): Promise<PreflightResult> {
  const tpl = cfg.commands.boxPreflight;
  if (!tpl) return { ok: true, skipped: "no commands.boxPreflight" };
  const champ = readState(cfg.stateDir).champion;
  if (!champ?.commit || !champ.pkg) return { ok: true, skipped: "no champion yet" };
  const src = path.join(cfg.stateDir, "trees", `${box}-preflight`);
  const out = path.join(cfg.stateDir, "box", box, "preflight");
  const foreign = await foreignServers(cfg, box, run).catch(() => undefined);
  if (foreign) {
    emitEvent(cfg, "infra", `box ${box} preflight: ${foreign}`, { box, stage: "preflight" });
    return { ok: false, detail: foreign };
  }
  try {
    fs.rmSync(src, { recursive: true, force: true });
    await git.exportTo(champ.commit, src);
    const vars = { src, pkg: champ.pkg, out, label: champ.label, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir };
    const r = await run(...shell(fillTemplate(tpl, vars)), { cwd: cfg.workspace, env: commandEnv(), timeoutMs });
    const detail = tailText(r.stdout + r.stderr, 600);
    if (r.code === 0) {
      // The workspace files the box's commands read must be there with this machine's content (t95: the gate's
      // gitignored bench/golden_dev.json was missing on rig3).
      const inputs = await verifyBoxInputs(cfg, box, vars, run);
      if (inputs.ok) return { ok: true, detail: `${detail}\n${inputs.detail}`.trim() };
      emitEvent(cfg, "infra", `box ${box} preflight: ${inputs.detail}`, { box, stage: "preflight" });
      return { ok: false, detail: inputs.detail };
    }
    emitEvent(cfg, "infra", `box ${box} preflight failed on the champion ${champ.label} (exit ${r.code}): the box's environment cannot run what a winning trial needs there, so its runner takes no trial until it is fixed: ${detail.slice(0, 400)}`, { box, stage: "preflight" });
    return { ok: false, detail };
  } catch (e) {
    const detail = (e as Error).message.slice(0, 400);
    emitEvent(cfg, "infra", `box ${box} preflight could not run: ${detail}`, { box, stage: "preflight" });
    return { ok: false, detail };
  } finally {
    fs.rmSync(src, { recursive: true, force: true });
  }
}

/** Every remote command template of a box configuration, filled with the run-wide values (others left as they are). */
function remoteCommands(cfg: LoomConfig, vars: Record<string, string>): string[] {
  const c = cfg.commands;
  const all = [c.perf, c.gate, c.profile, c.scenarios, c.unit, ...Object.values(c.perfFocus ?? {}), ...cfg.measure.guards.map((g) => g.command)].filter((x): x is string => !!x);
  const fill = (t: string) => t.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : k === "harness" ? HARNESS_ROOT : m));
  return all.map(fill);
}

/**
 * Check that the workspace files the box's commands read are on the box with this machine's content: one sha256sum
 * there through box-exec (which ships what it has not shipped), compared file by file; a mismatch is shipped again
 * (its marker removed) and checked once more. Directories are shipped by box-exec but not compared here.
 */
export async function verifyBoxInputs(cfg: LoomConfig, box: string, vars: Record<string, string>, run: Runner): Promise<{ ok: boolean; detail: string }> {
  const files = [...new Set(remoteCommands(cfg, vars).flatMap((c) => workspaceInputs(c, cfg.workspace, cfg.stateDir)))].filter((f) => fs.statSync(f).isFile()).sort();
  if (!files.length) return { ok: true, detail: "" };
  const map = cfg.boxes.find((b) => b.name === box)?.pathMap ?? {};
  const local = files.map((f) => createHash("sha256").update(inputContent(f, map)).digest("hex"));
  const marker = (f: string) => path.join(cfg.stateDir, "box", box, "inputs", createHash("sha256").update(f).digest("hex").slice(0, 16));
  const sq = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
  const check = async () => {
    const r = await run(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HARNESS_ROOT, "scripts", "box-exec.mjs"), cfg.workspace, box, `sha256sum ${files.map(sq).join(" ")}`], { cwd: cfg.workspace, env: commandEnv(), timeoutMs: 10 * 60_000 });
    const remote = r.stdout.trim().split("\n").map((l) => l.trim().split(/\s+/)[0]);
    return files.filter((_, i) => remote[i] !== local[i]);
  };
  let bad = await check();
  if (bad.length) {
    for (const f of bad) fs.rmSync(marker(f), { force: true });
    bad = await check();
  }
  const rel = (f: string) => path.relative(cfg.workspace, f);
  return bad.length
    ? { ok: false, detail: `input(s) not on the box with this machine's content after shipping: ${bad.map(rel).join(", ")}` }
    : { ok: true, detail: `inputs verified on ${box}: ${files.length} file(s) (${files.map(rel).slice(0, 6).join(", ")}${files.length > 6 ? ", ..." : ""})` };
}

/**
 * Model servers running on the box while its GPU lock has no holder (checked before and after looking): orphans of a
 * killed run, holding GPU memory, so every server a trial starts there fails (rig3 2026-11-26: two qwen35 gate servers,
 * ~84 GB GTT, RESOURCE_EXHAUSTED for t10, t14, t6). undefined when there are none (or the check is off).
 */
export async function foreignServers(cfg: LoomConfig, box: string, run: Runner): Promise<string | undefined> {
  const pattern = cfg.trial.foreignServers;
  if (!pattern) return undefined;
  const free = () => !gpuStatus(cfg.stateDir, box).holders.length;
  if (!free()) return undefined;
  // [l]oom-serve: the pattern must not match the command line that carries it.
  const self = pattern.split("|").map((a) => (/^[A-Za-z0-9]/.test(a) ? `[${a[0]}]${a.slice(1)}` : a)).join("|");
  const sq = (x: string) => `'${x.replace(/'/g, "'\\''")}'`;
  const cmd = `ps -eo pid=,ppid=,etimes=,args= | grep -E ${sq(self)} | grep -v grep; echo "gtt $(cat /sys/class/drm/card*/device/mem_info_gtt_used 2>/dev/null | head -1)"`;
  const r = await run(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HARNESS_ROOT, "scripts", "box-exec.mjs"), cfg.workspace, box, cmd], { cwd: cfg.workspace, env: commandEnv(), timeoutMs: 120_000 });
  const lines = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
  const gtt = Number(lines.find((l) => l.startsWith("gtt "))?.slice(4));
  const procs = lines.filter((l) => /^\d+\s+\d+\s+\d+\s/.test(l)).map((l) => {
    const [pid, ppid, secs, ...args] = l.split(/\s+/);
    return `pid ${pid} (parent ${ppid}${ppid === "1" ? ": orphaned" : ""}, ${Math.round(Number(secs) / 60)} min): ${args.join(" ").slice(0, 160)}`;
  });
  if (!procs.length || !free()) return undefined;
  return `${procs.length} model server(s) running on ${box} with no lock holder (foreign, e.g. orphans of a killed run)${Number.isFinite(gtt) && gtt > 0 ? `, GTT in use ${(gtt / 1e9).toFixed(1)} GB` : ""}: ${procs.join("; ")}. Stop them (by pid, after checking they are not another run's), then the runner takes trials there again.`;
}
