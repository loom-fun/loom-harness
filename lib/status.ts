/**
 * The harness's answers to "where are we": status text, revert, budget reminders.
 * Pure over the ledger, state and git, so each is tested without a model.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fingerprint, readBlessed, snapshotProtected } from "./protect.ts";
import { sdkIdentity } from "./sdkcheck.ts";
import { HARNESS_ROOT, type LoomConfig, fillTemplate } from "./config.ts";
import { emitEvent } from "./events.ts";
import { creditsMarkdown } from "./leads.ts";
import { headTailText, type Runner, tailText } from "./exec.ts";
import { commandEnv, shell, localEnv } from "./platform.ts";
import { formatUncreditedRefusal, uncreditedBorrowedTrials } from "./attribution.ts";
import { logTraffic, mapPaths, rsyncBytes, stripBoxNoise } from "./box.ts";
import { programsSha } from "./autorelease.ts";
import { Git } from "./git.ts";
import { type Ledger, formatRow } from "./ledger.ts";
import { deadRunningOwner, liveRunning, pidAlive } from "./queue.ts";
import { type HarnessState, budgetLeftMin, readState } from "./state.ts";

/** Trials that have already concluded (recorded in the ledger as a variant or written to results/). */
export function concludedTrials(stateDir: string, ledger: Ledger): Set<string> {
  const done = new Set<string>();
  for (const r of ledger.query({ kind: "variant" })) {
    if (r.label) done.add(r.label);
  }
  try {
    for (const f of fs.readdirSync(path.join(stateDir, "results"))) {
      const m = /^(t\d+)\.json(?:\.delivered)?$/.exec(f);
      if (m) done.add(m[1]);
    }
  } catch {
    // no results dir yet
  }
  return done;
}

/**
 * Sanitized read-only view of HarnessState activity (`busy`, `measuring`, `boxes`) dropping entries whose trial has
 * already concluded (or whose running `.owner` PID is dead) and is not actively held by a live runner.
 */
export function liveActivity(
  state: HarnessState,
  stateDir: string,
  ledger: Ledger,
  alive: (pid: number) => boolean = pidAlive,
): { state: HarnessState; liveRun: Set<string>; concluded: Set<string> } {
  const liveRun = new Set(liveRunning(stateDir, alive).map((i) => i.frozen.trial));
  const concluded = concludedTrials(stateDir, ledger);
  const isStale = (trial?: string) => !!trial && !liveRun.has(trial) && (concluded.has(trial) || deadRunningOwner(stateDir, trial, alive));

  const out: HarnessState = { ...state };
  if (isStale(out.measuring?.trial)) delete out.measuring;
  const busyTrial = out.busy ? /^(t\d+)\b/.exec(out.busy)?.[1] : undefined;
  if (isStale(busyTrial)) delete out.busy;
  if (out.boxes) {
    const boxes: NonNullable<HarnessState["boxes"]> = {};
    for (const [box, b] of Object.entries(out.boxes)) {
      if (!isStale(b.trial)) boxes[box] = b;
    }
    out.boxes = boxes;
  }
  return { state: out, liveRun, concluded };
}

export interface StatusInput {
  state: HarnessState;
  ledger: Ledger;
  jobs?: string[];
  /** Extra lines after the champion (lib/trialshow.ts championLines: its package and drift). */
  championExtra?: string[];
  /** trial.spread: where each trial's stage tasks run (lib/stages.ts stageLines). */
  stages?: string[];
  /** The workspace and model, first line (two workspaces may share the machine). */
  workspace?: string;
  dirtyFiles?: string[];
  /** The work queue, formatted. */
  queue?: string[];
  /** Trials and kept wins by source: the agent's own ideas vs leads (lib/creativity.ts). */
  sources?: string;
  /** Compact next-by-expected-gain lines (with prior closed-door tags when closedDoors.enabled). */
  next?: string[];
  /** Compact closed-door lines for the active queue item's families (lib/closeddoors.ts). */
  closedDoors?: string[];
  /** Recent keeps in sibling workspaces (lib/siblings.ts, Item 5). */
  siblingKeeps?: string[];
  /** Per-GPU backlog depth summary (lib/fleetrunner.ts, Item 2). */
  queueDepth?: string;
  now?: number;
}

/** Under about 1.5 KB: champion, progress against targets, budget, levers, what is running. */
export function formatStatus(i: StatusInput): string {
  const s = i.state;
  const lines: string[] = [];
  // Two workspaces may share the machine: say which one this is.
  if (i.workspace) lines.push(`workspace: ${i.workspace}`);
  if (s.champion) {
    const m = Object.entries(s.champion.metrics).map(([k, v]) => `${k}=${v.toFixed(2)}`).join(" ");
    lines.push(`champion ${s.champion.label}: ${m}`);
    if (s.targets) {
      lines.push(
        "targets: " +
          Object.entries(s.targets)
            .map(([k, t]) => (s.champion!.metrics[k] === undefined ? `${k} n/a` : `${k} ${((s.champion!.metrics[k] / t) * 100).toFixed(0)}% of ${t}`))
            .join(", "),
      );
    }
  } else lines.push("champion: none (the next loom_try measures the current tree as the baseline)");
  if (i.championExtra?.length) lines.push(...i.championExtra);
  const left = budgetLeftMin(s, i.now);
  if (left !== undefined) lines.push(left > 0 ? `budget: ${Math.round(left)} min left of ${Math.round(s.budget!.totalMin)}` : `budget: EXHAUSTED (${Math.round(-left)} min over); revert to the champion and finish`);
  if (s.busy) lines.push(`running: ${s.busy}`);
  if (s.measuring?.detail) lines.push(`measuring ${s.measuring.trial} (${s.measuring.stage}): ${s.measuring.detail}`);
  for (const [box, b] of Object.entries(s.boxes ?? {})) lines.push(`running on ${box}: ${b.trial}${b.stage ? ` (${b.stage})` : ""}${b.detail ? `: ${b.detail}` : ""}`);
  if (i.stages?.length) lines.push(...i.stages);
  if (s.champion?.measuredOn) lines.push(`(the champion's numbers were measured on ${s.champion.measuredOn})`);
  if (i.jobs?.length) lines.push(`jobs: ${i.jobs.join("; ")}`);
  if (i.dirtyFiles?.length) lines.push(`uncommitted: ${i.dirtyFiles.slice(0, 8).join(", ")}${i.dirtyFiles.length > 8 ? ` (+${i.dirtyFiles.length - 8})` : ""}`);
  const levers = i.ledger.levers();
  const open = levers.filter((l) => l.outcome === "open" || l.outcome === "inconclusive");
  const done = levers.filter((l) => l.outcome === "kept" || l.outcome === "rejected");
  lines.push(`levers: ${done.length} concluded, ${open.length} open${open.length ? ` (${open.map((l) => l.lever).slice(0, 6).join(", ")})` : ""}`);
  for (const l of done.slice(-5)) lines.push(`  ${l.lever}: ${l.outcome}${l.reason ? ` - ${l.reason.slice(0, 110)}` : ""}`);
  if (i.sources) lines.push(i.sources);
  if (i.next?.length) lines.push("next by expected gain:", ...i.next.map((l) => `  ${l}`));
  if (i.queueDepth) lines.push(i.queueDepth);
  if (i.siblingKeeps?.length) lines.push("sibling keeps (transfer candidates):", ...i.siblingKeeps.map((l) => `  ${l}`));
  if (i.closedDoors?.length) lines.push("closed doors (shared log):", ...i.closedDoors.map((l) => `  ${l}`));
  if (i.queue?.length) lines.push("queue:", ...i.queue.map((l) => `  ${l}`));
  const rows = i.ledger.query({ kind: "variant", limit: 4 });
  if (rows.length) lines.push("recent:", ...rows.map((r) => `  ${formatRow(r, { championEnv: s.champion?.env, maxVerdictChars: 160 })}`));
  return lines.join("\n");
}

/** Restore the working tree to the champion or a rejected trial's snapshot. The current tree is snapshotted first. */
export async function revert(git: Git, state: HarnessState, to: string | undefined, now = () => Date.now()): Promise<string> {
  let rev: string;
  let label: string;
  if (!to || to === "champion") {
    if (!state.champion?.commit) throw new Error("there is no champion commit to revert to yet");
    rev = state.champion.commit;
    label = `champion ${state.champion.label}`;
  } else if (/^t\d+$/.test(to)) {
    rev = `refs/loom-distro/trials/${to}`;
    label = `trial ${to}`;
  } else throw new Error("`to` must be 'champion' or a trial id like t3");
  const saved = `refs/loom-distro/trials/before-revert-${now().toString(36)}`;
  await git.snapshot(saved, `working tree before reverting to ${label}`);
  await git.restore(rev);
  return `Restored the working tree to ${label}. What you had was saved as ${saved}.`;
}

/** Reminders at 50, 80 and 100 percent of the budget, each once. */
export function budgetReminder(state: HarnessState, sent: Set<number>, now = Date.now()): string | undefined {
  if (!state.budget) return undefined;
  const used = (now - Date.parse(state.budget.startedAt)) / 60000 / state.budget.totalMin;
  for (const level of [1, 0.8, 0.5]) {
    if (used >= level && !sent.has(level)) {
      sent.add(level);
      for (const lower of [0.5, 0.8]) if (lower < level) sent.add(lower);
      const left = Math.round(state.budget.totalMin * (1 - used));
      return level >= 1
        ? "Budget exhausted. Stop optimizing: call loom_revert if the working tree holds an unproven change, then loom_finish on the champion."
        : `Budget check: ${Math.round(level * 100)}% used, about ${Math.max(0, left)} min left. Prefer levers with the largest expected gain; reserve time for loom_finish.`;
    }
  }
  return undefined;
}

export interface FinishResult {
  ok: boolean;
  stages: Array<{ name: string; ok: boolean; seconds: number; detail?: string }>;
  summary: string;
}

/** Run the configured final stages once on the champion, stopping at the first failure. */
/** The background job loom_finish starts (jobs.asyncFinish; scripts/finish-run.mjs). */
export const FINISH_JOB = "loom-finish";

export async function loomFinish(cfg: LoomConfig, run: Runner, ledger: Ledger, now = Date.now, frozen?: { label: string; pkg: string }, opts: { resume?: boolean; box?: string; programsOf?: (dir: string) => string | undefined } = {}): Promise<FinishResult> {
  const stages: FinishResult["stages"] = [];
  const state = readState(cfg.stateDir);
  // frozen: the champion when loom_finish was called (the background job finishes that one, even if another is kept).
  const live = state.champion;
  const champion = frozen ? { ...(live?.label === frozen.label ? live : {}), label: frozen.label, pkg: frozen.pkg } : live;
  if (!champion) return { ok: false, stages, summary: "No champion yet: run loom_try first." };
  // Refuse to finish a champion stage if any kept trial in the chain borrowed an external idea without a credit record.
  const uncredited = uncreditedBorrowedTrials(ledger, cfg.workspace, champion.label);
  if (uncredited.length) {
    return { ok: false, stages, summary: formatUncreditedRefusal(uncredited) };
  }
  // {src}: the champion commit's source (e.g. its kit, whose chat_probe.py the gates must render prompts with: a package
  // outside the workspace is not next to a kit, and the gates then render with the starter's and every reference
  // diverges at token 0), exported for the finish and removed after.
  let src = "";
  const commit = (champion as { commit?: string }).commit;
  if (Object.values(cfg.commands.finish ?? {}).some((t) => t.includes("{src}"))) {
    if (!commit) return { ok: false, stages, summary: `Finish needs the champion's source ({src}), but champion ${champion.label} has no commit.` };
    src = path.join(cfg.stateDir, "trees", `finish-${champion.label}`);
    fs.rmSync(src, { recursive: true, force: true });
    await new Git(run, cfg.workspace, cfg.source).exportTo(commit, src);
  }
  // {finishdir}: this run's own directory (finish.dir/<label>-<runid>), never reused, with a DONE file when the run is over.
  let finishdir = "";
  // resume: the leading stages that passed in this package's latest run (its DONE) are not run again, in that run's
  // directory (what they recorded is there): a card-evidence failure does not cost the gates' GPU time again.
  const reused = new Map<string, { seconds: number; dir: string }>();
  if (opts.resume && champion.pkg) {
    const root = path.join(cfg.workspace, cfg.finish.dir);
    const runs = (fs.existsSync(root) ? fs.readdirSync(root) : []).filter((d) => d.startsWith(`${champion.label}-`)).sort().reverse();
    for (const d of runs) {
      let done: { pkg?: string; stages?: Array<{ name: string; ok: boolean; seconds: number }> };
      try {
        done = JSON.parse(fs.readFileSync(path.join(root, d, "DONE"), "utf-8"));
      } catch {
        continue;
      }
      // Another build of this champion with the same programs (cleanChoices' clean rebuild, checked byte-identical):
      // its gates hold for this package too (t62: the finish ran on the measured, dirty package before the swap).
      if (done.pkg !== path.basename(champion.pkg)) {
        const programsOf = opts.programsOf ?? ((dir: string) => programsSha(cfg, dir));
        const mine = programsOf(champion.pkg);
        const theirs = done.pkg ? programsOf(path.join(path.dirname(champion.pkg), done.pkg)) : undefined;
        if (!mine || mine !== theirs) continue;
      }
      for (const name of Object.keys(cfg.commands.finish ?? {})) {
        const s = done.stages?.find((x) => x.name === name);
        if (!s?.ok) break;
        reused.set(name, { seconds: s.seconds, dir: path.join(root, d) });
      }
      if (reused.size) finishdir = path.join(root, d);
      break;
    }
  }
  if (!finishdir && Object.values(cfg.commands.finish ?? {}).some((t) => t.includes("{finishdir}"))) {
    finishdir = path.join(cfg.workspace, cfg.finish.dir, `${champion.label}-${now().toString(36)}`);
    fs.mkdirSync(finishdir, { recursive: true });
  }
  const vars = { pkg: champion.pkg ?? "", src, finishdir, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, label: champion.label };
  // The finish must not change a protected file (the goldens, the config): checked after every stage. Only checked,
  // never undone: a change that matches the blessed version (someone installed and blessed files meanwhile) is fine,
  // and putting files back could undo exactly that (it did once, 2026-11-25 17:40).
  const guard = snapshotProtected(cfg.workspace, cfg.protect);
  const unblessed = (files: string[]) => {
    const blessed = readBlessed(cfg.stateDir) ?? {};
    const now = fingerprint(cfg.workspace, cfg.protect);
    return files.filter((f) => now[f] !== blessed[f]);
  };
  try {
  for (const [name, tpl] of Object.entries(cfg.commands.finish ?? {})) {
    const prior = reused.get(name);
    if (prior) {
      stages.push({ name, ok: true, seconds: prior.seconds, detail: `reused: passed on this package in ${path.basename(prior.dir)}` });
      continue;
    }
    const t = now();
    // opts.box: this stage's box command (autoRelease.finishBoxes.stages) runs there, its {finishdir} copied back.
    const boxTpl = opts.box ? cfg.autoRelease.finishBoxes?.stages?.[name] : undefined;
    const r = boxTpl
      ? await runOnBox(cfg, run, opts.box!, boxTpl, vars, finishdir)
      : await run(...shell(fillTemplate(tpl, vars)), { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 4 * 3600_000, reapOnExit: true, memoryMax: cfg.jobs?.memoryMaxGB });
    const wrote = unblessed(guard.changed());
    const ok = r.code === 0 && !wrote.length;
    const detail = wrote.length
      ? `protected file(s) ${wrote.join(", ")} changed during this stage and do not match the blessed version (left as they are: check who wrote them; a finish stage must write to a scratch directory)${r.code !== 0 ? `; the stage also failed: ${tailText(r.stdout + r.stderr, 300)}` : ""}`
      : ok ? undefined : headTailText(r.stdout + r.stderr, 700, 500);
    stages.push({ name, ok, seconds: (now() - t) / 1000, detail });
    // The SDK each stage ran on ({finishdir}/stages-sdk.json): a resumed finish reuses earlier stages, and the card
    // must state the SDK its reused gates ran on (scripts/loom/card_inputs.py --sdk-json --finishdir).
    if (ok && finishdir) {
      const f = path.join(finishdir, "stages-sdk.json");
      let rec: Record<string, unknown> = {};
      try {
        rec = JSON.parse(fs.readFileSync(f, "utf-8"));
      } catch {
        // first stage of this run
      }
      fs.writeFileSync(f, `${JSON.stringify({ ...rec, [name]: sdkIdentity(cfg.venv) ?? null, ...(boxTpl ? { [`${name}.machine`]: opts.box } : {}) }, null, 1)}\n`);
    }
    if (!ok) break;
  }
  } finally {
    if (src) fs.rmSync(src, { recursive: true, force: true });
    if (finishdir) {
      const failedStage = stages.find((s) => !s.ok);
      fs.writeFileSync(path.join(finishdir, "DONE"), `${JSON.stringify({ verdict: failedStage ? `FAIL at ${failedStage.name}` : stages.length ? "PASS" : "INCOMPLETE", champion: champion.label, pkg: champion.pkg ? path.basename(champion.pkg) : undefined, stages, at: new Date(now()).toISOString() }, null, 1)}\n`);
    }
  }
  const failed = stages.find((s) => !s.ok);
  const total = Object.keys(cfg.commands.finish ?? {}).length;
  const summary = failed
    ? `Finish stopped at ${failed.name}: ${failed.detail}\n(${stages.length - 1} of ${total} stages passed)`
    : total === 0
      ? "No finish stages are configured (commands.finish)."
      : `Finish PASS on champion ${champion.label}: ${stages.map((s) => `${s.name} ${s.seconds.toFixed(0)}s`).join(", ")}`;
  // pkg: which build of the champion was finished (a release needs the finish of the package it publishes).
  ledger.append({ kind: "task", label: "finish", verdict: failed ? `FAIL at ${failed.name}` : "PASS", stages, text: headTailText(summary, 200, 300), evidence: champion.label, ...(champion.pkg ? { pkg: path.basename(champion.pkg) } : {}) });
  if (!failed && total > 0) emitEvent(cfg, "ready-for-release", `champion ${champion.label} passed every finish stage; publish with loom-pi release dev (main needs the user's approval)`, { champion: champion.label, metrics: (champion as any).metrics });
  // The generated roll-up never replaces a CREDITS.md that exists (it is curated by hand and committed): it goes beside
  // the harness state for whoever merges it.
  const credits = creditsMarkdown(cfg.stateDir);
  if (credits) {
    const target = path.join(cfg.workspace, "CREDITS.md");
    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, credits);
      return { ok: !failed && total > 0, stages, summary: `${summary}\nCREDITS.md written: credit the techniques it lists in the model card.` };
    }
    fs.writeFileSync(path.join(cfg.stateDir, "credits-rollup.md"), credits);
    return { ok: !failed && total > 0, stages, summary: `${summary}\nCREDITS.md exists and was left as it is; the harness's roll-up is in ${path.join(cfg.stateDir, "credits-rollup.md")} to merge.` };
  }
  return { ok: !failed && total > 0, stages, summary };
}

/**
 * A fingerprint of what loom_status reads (events, state, ledger, inbox, queue, running, results, jobs, stage tasks):
 * the same fingerprint within 60 s returns the previous snapshot instead of rebuilding it (agents polled status ~9/h).
 */
export function statusFingerprint(stateDir: string): string {
  const parts: string[] = [];
  for (const f of ["events.jsonl", "state.json", "experiments.jsonl", "inbox.jsonl"]) {
    try {
      const st = fs.statSync(path.join(stateDir, f));
      parts.push(`${f}:${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push(`${f}:-`);
    }
  }
  for (const d of ["queue", "running", "results", "jobs", "stages/queue", "stages/running", "stages/done"]) {
    try {
      const dir = path.join(stateDir, d);
      for (const f of fs.readdirSync(dir).sort()) parts.push(`${d}/${f}:${fs.statSync(path.join(dir, f)).mtimeMs}`);
    } catch {
      parts.push(`${d}:-`);
    }
  }
  return parts.join("|");
}

/** A finish stage on a box: its command with the box's variables, through box-exec; then the box's finishdir back here. */
async function runOnBox(cfg: LoomConfig, run: Runner, boxName: string, tpl: string, vars: Record<string, string>, finishdir: string) {
  const box = cfg.boxes.find((b) => b.name === boxName);
  if (!box) return { code: 1, stdout: "", stderr: `finish box ${boxName} is not in boxes` };
  const bv = { ...vars, ...(box.vars.python ? { python: box.vars.python } : {}), ...(box.vars.venv ? { venv: box.vars.venv } : {}), ...(box.vars.skills ? { skills: box.vars.skills } : {}) };
  const r = await run(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(HARNESS_ROOT, "scripts", "box-exec.mjs"), cfg.workspace, boxName, fillTemplate(tpl, bv)], { cwd: cfg.workspace, env: commandEnv(), timeoutMs: 4 * 3600_000, reapOnExit: true });
  if (finishdir) {
    const e = [box.sshBin, ...box.sshArgs].map((x) => `'${x.replace(/'/g, "'\\''")}'`).join(" ");
    const back = await run("rsync", ["-a", "--exclude", "llama_cache", ...(cfg.transfer.log ? ["--stats"] : []), "-e", e, `${box.host}:${mapPaths(finishdir, box.pathMap)}/`, `${finishdir}/`], { cwd: cfg.workspace, timeoutMs: 600_000 });
    if (cfg.transfer.log && back.code === 0) logTraffic(path.join(cfg.stateDir, "box", boxName), `finish ${path.basename(finishdir)}`, "down", rsyncBytes(back.stdout));
    if (back.code !== 0) return { code: back.code ?? 1, stdout: stripBoxNoise(r.stdout), stderr: `${stripBoxNoise(r.stderr)}\ncopying ${boxName}'s finish directory back failed: ${back.stderr || back.stdout}` };
  }
  // The box's login banner would take the room the failure's cause needs in the stage detail.
  return { ...r, stdout: `[${boxName}] ${stripBoxNoise(r.stdout)}`, stderr: stripBoxNoise(r.stderr) };
}
