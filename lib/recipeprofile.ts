/**
 * The recipe's profile step (docs/submit.md "Profile"): run, fetch and parse are scripts; reading stays with the agent.
 * `loom_profile {scenario, recipe?, commit?}` (with a recipe that has a `profile`) runs the profile command on the
 * recipe's machine through its transport (the commit staged and built once, like any candidate), brings back the
 * results it names, and runs the recipe's parser on this machine, so the agent receives a compact hotspot table
 * (kernel, time %, calls), never raw traces. Without a parser, `LOOM_HOTSPOT {"kernel","pct","calls","ms"?}` lines in
 * the step's log make the table (a parser that has to run where the traces are prints those). The profile of a keep
 * (lib/submitrun.ts) uses the same table.
 *
 * It runs as a job (scripts/profile-run.mjs, job loom-profile-*): the job's end wakes the agent with the table.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Runner } from "./exec.ts";
import { type Recipe, fillStep, machineVars, parseRecipe, submitRecipes } from "./recipe.ts";
import { type Arm, type SessionDeps, recipeSession, waitNote } from "./recipesession.ts";
import { readState } from "./state.ts";
import { relevantLines } from "./submitclass.ts";
import { type SpawnFn, spawnCollect } from "./transport.ts";

/** Jobs that run a recipe profile; their end delivers the table (a longer tail than other jobs: extensions/jobs.ts). */
export const PROFILE_JOB_PREFIX = "loom-profile-";

/**
 * Start a recipe profile as a job (scripts/profile-run.mjs); the job's end wakes the agent with the table. Refused when
 * the recipe or scenario cannot run, so the agent hears it now rather than from a failed job.
 */
export function startProfileJob(cfg: Parameters<typeof parseRecipe>[0] & { workspace: string; stateDir: string }, store: { start(o: { name: string; cmd: string; cwd: string }): unknown }, input: ProfileRun, now = Date.now()): { ok: boolean; text: string; job?: string } {
  const pr = profileRecipe(cfg, input.recipe);
  if ("error" in pr) return { ok: false, text: `Not profiled: ${pr.error}.` };
  const sc = pr.recipe.profile!.scenarios;
  if (sc && !sc.includes(input.scenario)) return { ok: false, text: `Not profiled: scenario ${input.scenario} is not one of ${sc.join(", ")} (recipe ${pr.recipe.name}).` };
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const job = `${PROFILE_JOB_PREFIX}${input.scenario}-${now.toString(36)}`.replace(/[^\w.-]/g, "_");
  const script = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "profile-run.mjs");
  const cmd = `node --disable-warning=ExperimentalWarning ${q(script)} ${q(cfg.workspace)} ${q(input.scenario)} ${q(pr.recipe.name)}${input.commit ? ` ${q(input.commit)}` : ""}`;
  store.start({ name: job, cmd, cwd: cfg.workspace });
  return { ok: true, job, text: `${job}: profiling ${input.commit && input.commit !== "champion" ? input.commit : "the champion"} in ${input.scenario} with recipe ${pr.recipe.name}. The hotspot table arrives when the job ends (it may wait for the machine's lock); do not poll.` };
}

/** The recipe loom_profile uses: the one named, else `default` when it has a profile, else the first with one. */
export function profileRecipe(cfg: Parameters<typeof parseRecipe>[0], name?: string): { recipe: Recipe } | { error: string } {
  const names = name ? [name] : ["default", ...Object.keys(submitRecipes(cfg)).filter((n) => n !== "default")];
  for (const n of names) {
    const p = parseRecipe(cfg, n);
    if ("errors" in p) {
      if (name) return { error: p.errors.join("; ") };
      continue;
    }
    if (p.recipe.profile) return { recipe: p.recipe };
    if (name) return { error: `recipe ${name} has no profile step (submit.recipes.${name}.profile.cmd)` };
  }
  return { error: "no recipe in submit.recipes has a profile step (profile.cmd)" };
}

/** LOOM_HOTSPOT lines as a table, by time % (pure). */
export function hotspotTable(log: string, maxLines = 40): string | undefined {
  const rows: Array<{ kernel: string; pct: number; calls?: number; ms?: number }> = [];
  for (const m of log.matchAll(/^LOOM_HOTSPOT[ \t]+(.+)$/gm)) {
    try {
      const j = JSON.parse(m[1]);
      if (typeof j?.kernel === "string" && Number.isFinite(Number(j.pct))) rows.push({ kernel: j.kernel, pct: Number(j.pct), ...(Number.isFinite(Number(j.calls)) ? { calls: Number(j.calls) } : {}), ...(Number.isFinite(Number(j.ms)) ? { ms: Number(j.ms) } : {}) });
    } catch {
      // not a hotspot line
    }
  }
  if (!rows.length) return undefined;
  rows.sort((a, b) => b.pct - a.pct);
  const w = Math.min(60, Math.max(6, ...rows.map((r) => r.kernel.length)));
  const shown = rows.slice(0, maxLines);
  return [
    `${"kernel".padEnd(w)}  time %    calls        ms`,
    ...shown.map((r) => `${r.kernel.slice(0, w).padEnd(w)}  ${r.pct.toFixed(1).padStart(6)}  ${String(r.calls ?? "").padStart(7)}  ${r.ms !== undefined ? r.ms.toFixed(2).padStart(8) : ""}`.trimEnd()),
    ...(rows.length > shown.length ? [`(${rows.length - shown.length} more below ${shown.at(-1)!.pct.toFixed(1)}%)`] : []),
  ].join("\n");
}

/** Cap a parser's output to what the agent should read. */
const cap = (text: string, maxLines: number, maxChars = 4000) => {
  const lines = text.trim().split("\n");
  const kept = lines.slice(0, maxLines).join("\n");
  return `${kept.length > maxChars ? kept.slice(0, maxChars) : kept}${lines.length > maxLines || kept.length > maxChars ? `\n(cut at ${maxLines} lines; the parser's whole output is in the profile's directory)` : ""}`;
};

/**
 * The table of a finished profile step: the recipe's parser on this machine, else LOOM_HOTSPOT lines, else the log's
 * last lines with a note. `dir` is the step's local directory, `log` its log text, `files` the fetched results.
 */
export async function profileTable(r: Recipe, o: { dir: string; log: string; files: Record<string, string>; vars: Record<string, string>; cwd: string; spawn?: SpawnFn }): Promise<string> {
  const p = r.profile!;
  const logFile = path.join(o.dir, "step.log");
  if (!fs.existsSync(logFile)) {
    fs.mkdirSync(o.dir, { recursive: true });
    fs.writeFileSync(logFile, o.log);
  }
  if (p.parse) {
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const cmd = fillStep(p.parse, { ...o.vars, dir: o.dir, log: logFile, files: Object.values(o.files).map(q).join(" ") });
    const res = await (o.spawn ?? spawnCollect)("bash", ["-c", cmd], { cwd: o.cwd, timeoutMs: 600_000 });
    fs.writeFileSync(path.join(o.dir, "table.txt"), res.stdout);
    if (res.code === 0 && res.stdout.trim()) return cap(res.stdout, p.maxLines);
    return `the parser failed (exit ${res.code}): ${relevantLines(`${res.stdout}\n${res.stderr}`, { tailLines: 8, maxChars: 1200 })}`;
  }
  const t = hotspotTable(o.log, p.maxLines);
  if (t) return t;
  return `no parser (profile.parse) and no LOOM_HOTSPOT lines; the log's last lines:\n${o.log.trim().split("\n").slice(-20).join("\n")}`;
}

export interface ProfileRun {
  recipe?: string;
  /** A commit (full or abbreviated) or "champion" (default). */
  commit?: string;
  scenario: string;
}

/** Run one profile to its table (the job's whole output). */
export async function runRecipeProfile(d: SessionDeps & { run: Runner }, input: ProfileRun): Promise<{ ok: boolean; text: string; dir: string }> {
  const { cfg, git } = d;
  const now = d.now ?? Date.now;
  const pr = profileRecipe(cfg, input.recipe);
  if ("error" in pr) return { ok: false, text: `Not profiled: ${pr.error}.`, dir: "" };
  const r = pr.recipe;
  const p = r.profile!;
  if (p.scenarios && !p.scenarios.includes(input.scenario)) return { ok: false, text: `Not profiled: scenario ${input.scenario} is not one of ${p.scenarios.join(", ")} (recipe ${r.name} profile.scenarios).`, dir: "" };
  if (!/^[\w.:+-]{1,60}$/.test(input.scenario)) return { ok: false, text: `Not profiled: scenario ${JSON.stringify(input.scenario)}: letters, digits and . : + - _ only.`, dir: "" };
  const champState = readState(cfg.stateDir).champion;
  const champCommit = champState?.commit ?? (await git.head());
  if (!champCommit) return { ok: false, text: "Not profiled: no champion and no HEAD commit.", dir: "" };
  let commit = champCommit;
  if (input.commit && input.commit !== "champion") {
    const c = await d.run("git", ["rev-parse", "--verify", "-q", `${input.commit}^{commit}`], { cwd: cfg.submit.repo });
    if (c.code !== 0) return { ok: false, text: `Not profiled: ${input.commit} is not a commit in ${cfg.submit.repo}.`, dir: "" };
    commit = c.stdout.trim();
  }
  const label = commit === champCommit ? `champion ${champState?.label ?? commit.slice(0, 10)}` : commit.slice(0, 10);
  const id = `p${new Date(now()).toISOString().replace(/[-:.TZ]/g, "").slice(2, 14)}-${input.scenario}`.replace(/[^\w.-]/g, "_");
  const dir = path.join(cfg.stateDir, "submit", "profiles", id);
  fs.mkdirSync(dir, { recursive: true });
  const champArm: Arm = { commit: champCommit, env: champState?.env ?? {}, champion: true };
  const arm: Arm = commit === champCommit ? champArm : { commit, env: champState?.env ?? {} };
  const ses = recipeSession(d, r, { trial: id, dir, lever: `profile ${input.scenario}`, champion: champArm, changed: [] });
  const fail = (why: string, tail: string) => ({ ok: false, text: `Profile of ${label} in ${input.scenario} on ${ses.measuredOn}: not run: ${why}\n${relevantLines(tail, { tailLines: 10, maxChars: 1500 })}`, dir });
  const prep = await ses.prepare(arm);
  if (prep && !prep.ok) return fail(`${prep.cls}: ${prep.why}`, prep.tail);
  const s = await ses.simple("profile", arm, p.cmd, { vars: { scenario: input.scenario }, ...(p.results ? { results: p.results } : {}), ...(p.timeoutS ? { timeoutS: p.timeoutS } : {}) });
  if (!s.ok) return fail(`${s.cls}: ${s.why}${ses.retries ? ` (after ${ses.retries} retries)` : ""}`, s.tail);
  const vars = { ...ses.armVars(arm), scenario: input.scenario, step: path.basename(ses.lastDir) };
  const table = await profileTable(r, { dir: ses.lastDir, log: s.r.tail, files: s.r.files, vars: { ...machineVars(cfg, r), ...vars }, cwd: cfg.workspace, ...(d.spawn ? { spawn: d.spawn } : {}) });
  const w = waitNote(ses.waits, ses.measuredOn);
  return { ok: true, text: [`Profile of ${label} in ${input.scenario} on ${ses.measuredOn} (recipe ${r.name}):`, table, `Raw outputs: ${ses.lastDir}`, ...(w ? [`note: ${w}`] : [])].join("\n"), dir };
}
