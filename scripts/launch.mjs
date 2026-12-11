// loom-pi: the launcher. Pure planning (`plan`) is separated from doing (`main`) so it can be tested.
//
//   loom-pi [DIR] [options] [-- pi options...]     run pi with loom-distro layered on top of your setup
//   loom-pi headless TASK|@FILE [options]           run one task unattended (result-line contract, continues if silent)
//   loom-pi init [--git]                            write loom-distro.json for this workspace
//   loom-pi doctor                                  read-only checks of everything the distro needs
//   loom-pi trace|stats [args]                      query the trace store

import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { laneArgs, laneCfg, laneConflicts, laneSettings } from "../lib/laneisolation.ts";
import { readConfigRaw } from "../lib/config.ts";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const HELP = `loom-pi: pi with the loom-distro tools (loom_try, compaction, trace, jobs, edit tools)

usage:
  loom-pi [DIR] [options] [-- <pi options>]
  loom-pi headless TASK|@FILE run one task unattended in a fresh session: orientation from the ledger, a
                              LOOM_RESULT line required, continued if it goes silent, hard deadline from --budget
  loom-pi init [--git]        write loom-distro.json here (and with --git, git init + exclude .loom-distro)
  loom-pi doctor              check pi, python, git, workspace, SDK, GPU state, config (read-only)
  loom-pi trace <args>        tools/trace.py on this workspace's trace store (summary, tools, rereads, ...)
  loom-pi stats [SESSION]     session-stats on a pi session file (default: the latest for this directory)
  loom-pi leads [add [--update] FILE | link LEAD-ID TRIAL... | reject LEAD-ID --reason TEXT | credits]
                              list leads and their status; add cards from a JSON array or JSONL file (prose
                              ideas with credits; code is refused); print CREDITS.md
  loom-pi digest [--changed | --wait [--heartbeat MIN] [--every S]] [--project NAME] [--memo NAME|FILE] [WORKSPACE...]
                              one line per workspace (session, champion, item, trials, jobs with its tracks', inbox,
                              block, and stall flags once a threshold is crossed: OVERDUE job, STALE-BLOCK, idle /
                              IDLE-NO-WORK, STUCK-TOOL, DIALOG in its pane) and the events since the last --changed digest; --changed prints only what moved, else "no changes"
                              (for an overseer's scheduled check: one call instead of reading panes); --wait blocks,
                              looking every S seconds (60), until something needs the overseer (a new or stepped-up
                              flag, session down, new champion, question/stall/verdict/incident/release event, a new
                              verdict.json, mail to "overseer" or $LOOM_MAIL_ROLE): it prints why, then every line;
                              after --heartbeat MIN (180) with nothing, "nothing actionable in N h". --project NAME:
                              the project's registered lanes and their tracks, and its mail. Each caller has its own
                              memo (by $LOOM_MAIL_ROLE and mode) unless --memo names one
  loom-pi overseer install-hooks DIR [--state FILE]...
                              print (never write) the Claude Code SessionStart hook for DIR/.claude/settings.json that
                              prints OVERSEER.md and OVERSEER_STATE.md (or the --state files, or $LOOM_OVERSEER_STATE)
                              back into an overseer's context after a compaction or resume
  loom-pi tell [--now | --next | --after | --wake | --rule] TEXT
                              message the running agent without touching its pane: with its next wake-up while it
                              waits on a trial or job, else when its run ends (default, --wake: waking an idle agent
                              re-sends its whole context), at the next turn boundary (--now: only when it changes what
                              the agent is doing now), when its run ends even if it waits (--next), after the current
                              queue item (--after); --rule adds a standing rule it keeps after every compaction
  loom-pi pane state|read|ping TARGET [--json] [--lines N] [TEXT]
                              another agent's pane, under tmux (%N) or herdr (pane id or agent name): state shows the
                              agent, idle/working/blocked and any draft; read prints the screen; ping types TEXT and
                              Enter unless a draft is there or the agent is blocked; an agent mid-turn is busy, not an
                              error (loom-pi tell reaches it on wake) (docs/terminal-mux.md)
  loom-pi pane new NAME [DIR] [--herdr-workspace LABEL] [--kind loom-pi|claude [--compact-window N] [--state FILE]...] [-- ARGS]
                              start loom-pi DIR (or with --kind claude, Claude Code in DIR, e.g. the project's
                              overseer; ARGS go to claude) as a herdr agent named NAME, in a tab NAME of the caller's
                              herdr workspace (else LABEL; outside herdr, DIR's parent folder name); pi gets piModel
                              and thinking from DIR's loom-distro.json unless ARGS give them, and is refused with no
                              model; the folder is trusted first; the agent is recorded for list/relaunch/restore;
                              Claude gets CLAUDE_CODE_AUTO_COMPACT_WINDOW (--compact-window, else DIR's
                              claudeAgent.autoCompactWindow, else 200000; 0: unset) and with --state
                              LOOM_OVERSEER_STATE for its SessionStart hook (loom-pi overseer install-hooks)
  loom-pi pane wait TARGET [--until idle|working|blocked|done]... [--timeout MIN]
                              wait for a herdr agent's state (default: idle, done or blocked) instead of polling
  loom-pi pane list [PROJECT] [--json]
                              every herdr agent (name, project, pane, state, folder), and recorded agents that are gone
  loom-pi pane close|rename|move|keys|answer TARGET ...
                              close TARGET (and forget it); rename TARGET NAME; move TARGET WORKSPACE (keeps its
                              name); keys TARGET KEY... (ctrl+c esc enter down; tmux C-c/Escape/Enter work too);
                              answer TARGET yes|no|esc (a pi or Claude select dialog)
  loom-pi pane relaunch NAME [--resume] | restore [PROJECT] [--all]
                              start a recorded agent again with its folder, model and name (restore: every recorded
                              agent of this project, or all, on their sessions); a live agent is never started twice,
                              an unnamed one of its kind in its folder is named again instead
  loom-pi lease keep [--once] [--every MIN] [--project NAME] | install
                              extend the leases of machines the fleet uses (gpuLocks.lockOnly, leases.machines, any
                              lock held or waited for, over the registered lanes) when less than leases.marginMin
                              (45) is left, with this workspace's leases.list and leases.extend commands; never takes,
                              releases or renews a run-out lease; nothing configured: nothing done; install prints
                              the systemd --user timer commands (runs nothing)
  loom-pi watchdog [--once] [--restart] [--every S] | install
                              from outside herdr (a systemd --user timer): herdr's server down, registered agents
                              (~/.cache/loom-harness/agents.json) missing, lanes whose pi exited in their pane; an
                              incident event and a ping to <project>-overseer per new problem; --restart starts dead
                              lanes again with --continue; install prints the systemd commands (runs nothing)
  loom-pi queue [add TITLE [--detail TEXT] [--goal TEXT] [--metric M --target T] [--constraints TEXT] [--bound TEXT] [--at N] | move ID N | drop ID | reopen ID]
                              the work queue the agent follows, in order (no arguments: list it)
  loom-pi events [--wait] [--from N] [--type T]... [--timeout MIN] [--json]
                              what happened (questions, stalls, kept changes, ...); --wait sleeps until the next one
  loom-pi status [--watch [SECONDS]]
                              what the run is doing now and how close it is: queue item, trial and stage, progress
                              vs baseline and targets, queue estimate, recent events
  loom-pi targets name=value,...
                              set progress targets for a running workspace (e.g. dec_tps=56,pf8k_tps=2200)
  loom-pi pause [--now] [--reason TEXT]
                              pause the run: the agent checkpoints and writes a handoff, the session compacts, and
                              nothing new starts (trials, continues, inbox); a running trial finishes (--now stops
                              it and requeues it); the budget clock stops
  loom-pi resume [--skip-checks] [--force]
                              check what changed while paused, re-measure the champion after a long pause or a
                              change, and continue the agent from its handoff (starting pi again if it was closed)
  loom-pi options [verdict FLAG VERDICT WHY]
                              the loom-serve flags this workspace leaves at their default and the verdict on each
                              (candidate, no_effect, default_already, changes_workload, not_usable), per SDK
  loom-pi rank                forecast every open lead and untried idea now (the ranker companion) and print the
                              opportunity map and the ranking
  loom-pi reload [--now]      reload the harness in the running session (new code or config) when the prompt cache
                              is cold anyway (idle past its TTL, after a compaction; at most 60 min), batching
                              requests; --now: at the end of the current run. It then continues where it was
  loom-pi orchestrate [--once]
                              start the event-driven orchestrator as a job (orchestrator.enabled): a claude -p
                              wake-up per batch of events it watches, logged to .loom-distro/orchestrator.log;
                              --once: one wake-up now, here
  loom-pi decide TEXT         record a decision for the orchestrator (it wakes on it)
  loom-pi research [--once] [--question TEXT]
                              research rounds (lib/researchround.ts): --question records a question for the next round;
                              --once runs one round now; otherwise starts the scheduled loop (job supervise-research)
  loom-pi gpu status [GPU] | lock GPU --purpose TEXT [--priority P] [--timing] [--eta MIN] [--who NAME] [--pid PID] [--wait S]
              [--hold-min N] | acquire GPU --purpose TEXT [lock options] | unlock|release GPU ID | run GPU [lock options] -- CMD...
              | halt-clear BOX --reason TEXT | usage [--hours N] [WS...]
                              one lock per GPU (lib/gpulock.ts; GPU:DEV for a box's device): waiters by priority
                              (trial, quality, replay, other) then first come; lock follows --pid (default: the calling
                              shell), or with --hold-min outlives it for N minutes; acquire waits for its turn and then
                              holds it N (--hold-min, default 240) minutes or until release (lock-only machines such as
                              gpuLocks.lockOnly: run it as a job, its end says you hold it); run holds it for CMD;
                              halt-clear: a box runner's HALT, after a health check (lib/boxrun.ts); usage: per box
                              from box-runs.jsonl, busy %, wait/hold hours, empty-queue minutes (lib/boxruns.ts)
  loom-pi submit status | list | calibrate [RECIPE] [--pairs N] | release [RECIPE] [--commit C]
              | approve-release RECIPE COMMIT [--by NAME]
                              loom_submit (docs/submit.md): candidates in flight and the latest verdicts; the recipes
                              and whether each can run; an A/A run of a recipe's bench (the champion on both arms)
                              that sets the noise floors for its machine (box or box:device); release: a release
                              recipe's steps for a commit (default the champion), stopping before publish steps
                              until approve-release records a person's approval for that exact commit
  loom-pi lint PKG [--vs PKG | --all]
                              the static lint of a built package (lib/lint.ts): concurrent write/read hazards and
                              approximate math; findings new vs --vs (default: the champion's package), or --all;
                              exits 1 when there are new findings
  loom-pi approve|decline TRIAL [--by NAME]
                              the user's decision on a correctness fix that asked for a perf exemption and was
                              slower than its champion: approve keeps it (tagged perf-exempt), decline rejects it
  loom-pi unregister TRIAL      take a demoted trial's cleanChoices rules back out of the knowledge base's model node
  loom-pi numeric [LABEL]       run the strict quality gate on a dev release (default the last), report only (quality.numericGate); --status shows it
  loom-pi release dev|main [--approved]
                              run commands.release.<dev|main> for a champion that passed loom_finish (main only
                              with --approved, typed by the user)
  loom-pi scout [--max N] [--query TERM]...
                              search GitHub for work on this device and the champion's hot kernels, check what
                              it finds, and add leads (scout.model in loom-distro.json reads; safe while a run goes)

options:
  --agent remote|local        where the agent model runs (local shares GPU memory with the model under test)
  --companion NAME=KIND:MODEL[:EFFORT]
                              define or change a companion for this run (repeatable), e.g.
                              --companion designer=claude:opus:max --companion scout=pi:gw/deepseek:high
  --budget 3h | 90m           start the optimization budget clock
  --targets k=v,k=v           progress targets, e.g. dec_tps=56,pf8k_tps=2000
  --isolated                  use a separate pi config dir (~/.loom-distro/agent) instead of ~/.pi
  --copy-models               with --isolated: copy models.json from ~/.pi/agent on first use
  --dry-run                   print what would run and exit
  --help

Everything after -- goes to pi unchanged, e.g.  loom-pi -- --model gpt-6.1-sol --thinking xhigh
`;

/** Parse launcher arguments. Anything after `--` belongs to pi. */
export function parseArgs(argv) {
  const out = { cmd: "run", dir: undefined, companions: {}, agent: undefined, budget: undefined, targets: undefined, excludeTools: undefined, noAgentsAddendum: false, isolated: false, copyModels: false, dryRun: false, git: false, help: false, rest: [], piArgs: [] };
  const args = [...argv];
  const dd = args.indexOf("--");
  if (dd >= 0) {
    out.piArgs = args.slice(dd + 1);
    args.length = dd;
  }
  const first = args[0];
  if (["init", "doctor", "trace", "stats", "headless", "leads", "scout", "tell", "queue", "events", "release", "reload", "bless", "status", "targets", "pause", "resume", "rank", "unregister", "approve", "decline", "numeric", "orchestrate", "decide", "lint", "gpu", "devlab", "research", "pane", "digest", "options", "overseer", "lease", "submit"].includes(first)) {
    out.cmd = first;
    args.shift();
  }
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const val = () => {
      const v = args[++i];
      if (v === undefined) throw new Error(`${a} needs a value`);
      return v;
    };
    if (a === "--agent") out.agent = val();
    else if (a === "--companion") Object.assign(out.companions, parseCompanion(val()));
    else if (a === "--budget") out.budget = val();
    else if (a === "--targets") out.targets = val();
    else if (a === "--exclude-tools") out.excludeTools = val();
    else if (a === "--no-agents-addendum") out.noAgentsAddendum = true;
    else if (a === "--isolated") out.isolated = true;
    else if (a === "--copy-models") out.copyModels = true;
    else if (a === "--dry-run") out.dryRun = true;
    else if (a === "--git") out.git = true;
    else if (a === "--help" || a === "-h") out.help = true;
    else if (a.startsWith("--") && out.cmd === "run") throw new Error(`unknown option ${a} (pass pi options after --)`);
    else if (out.cmd === "run" && !out.dir) out.dir = a;
    else out.rest.push(a);
  }
  if (out.agent && !["remote", "local"].includes(out.agent)) throw new Error("--agent must be remote or local");
  return out;
}

/** `designer=claude:opus:xhigh` or `scout=pi:gw/deepseek:high` -> {designer: {kind, model, effort}}. */
export function parseCompanion(text) {
  const m = /^([\w-]{1,32})=(claude|pi):([^:]+)(?::(\w+))?$/.exec(text);
  if (!m) throw new Error(`--companion must look like name=claude:opus:xhigh or name=pi:provider/model:high, got ${JSON.stringify(text)}`);
  const [, name, kind, model, effort] = m;
  return { [name]: { kind, model, ...(effort ? { effort } : {}) } };
}

export function parseBudget(text) {
  const m = /^(\d+(?:\.\d+)?)\s*(h|m)?$/.exec((text ?? "").trim());
  if (!m) throw new Error(`budget must look like 3h or 90m, got ${JSON.stringify(text)}`);
  return Number(m[1]) * (m[2] === "h" ? 60 : 1);
}

export function parseTargets(text) {
  const out = {};
  for (const kv of (text ?? "").split(",").filter(Boolean)) {
    const [k, v] = kv.split("=");
    if (!k || !Number.isFinite(Number(v))) throw new Error(`bad target ${JSON.stringify(kv)}; use name=number`);
    out[k.trim()] = Number(v);
  }
  return out;
}

/** The nearest directory at or above `start` containing loom-distro.json, else `start`. */
export function findWorkspace(start, exists = fs.existsSync) {
  for (let d = path.resolve(start); ; d = path.dirname(d)) {
    if (exists(path.join(d, "loom-distro.json"))) return d;
    if (path.dirname(d) === d) return path.resolve(start);
  }
}

export function resolvePi(env, exists = fs.existsSync, home = os.homedir()) {
  if (env.LOOM_PI_BIN) return env.LOOM_PI_BIN;
  for (const dir of (env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, "pi");
    if (dir && exists(p)) return p;
  }
  const fallback = path.join(home, ".pi", "agent", "bin", "pi");
  return exists(fallback) ? fallback : undefined;
}

/**
 * Decide exactly what to run. Layered mode (default) uses the user's normal pi config and adds the distro with
 * per-process flags, so ~/.pi is never touched. Isolated mode uses its own config directory.
 */
/** The workspace's configured venv (loom-distro.json "venv", ~ expanded), if it exists. */
function configuredVenv(workspace, rawCfg, exists, home) {
  const v = rawCfg?.venv;
  if (typeof v !== "string" || !v) return undefined;
  const abs = v.startsWith("~/") ? path.join(home, v.slice(2)) : path.resolve(workspace, v);
  return exists(abs) ? abs : undefined;
}

export function plan(opts, env, cwd, { exists = fs.existsSync, home = os.homedir(), read = (f) => fs.readFileSync(f, "utf-8") } = {}) {
  const notes = [];
  const workspace = findWorkspace(opts.dir ? path.resolve(cwd, opts.dir) : cwd, exists);
  const pi = resolvePi(env, exists, home);
  if (!pi) throw new Error("pi was not found on PATH (set LOOM_PI_BIN, or install pi)");
  let appendAgentsLoom = !opts.noAgentsAddendum;
  const cfgPath = path.join(workspace, "loom-distro.json");
  let rawCfg = {};
  if (exists(cfgPath)) {
    try {
      rawCfg = readConfigRaw(cfgPath, read);
    } catch (e) {
      // A broken extends chain is refused; an unreadable file itself means defaults, as before.
      if (/extends/.test(e.message)) throw e;
    }
  }
  if (rawCfg?.prompt?.appendAgentsLoom === false) appendAgentsLoom = false;
  // lane.globalExtensions "none": -ne, then only the harness and the allowed paths (lib/laneisolation.ts).
  const args = [...laneArgs(laneCfg(rawCfg.lane), workspace, home), "-e", ROOT, ...(appendAgentsLoom ? ["--append-system-prompt", path.join(ROOT, "config", "AGENTS.loom.md")] : [])];
  const skills = path.join(ROOT, "skills");
  if (exists(skills)) args.push("--skill", skills);
  const runEnv = { LOOM_DISTRO_ROOT: ROOT };
  if (opts.excludeTools) runEnv.LOOM_EXCLUDE_TOOLS = opts.excludeTools;
  if (opts.agent) runEnv.LOOM_DISTRO_AGENT = opts.agent;
  if (Object.keys(opts.companions ?? {}).length) runEnv.LOOM_DISTRO_COMPANIONS = JSON.stringify(opts.companions);
  if (opts.isolated) {
    const dir = path.join(home, ".loom-distro", "agent");
    runEnv.PI_CODING_AGENT_DIR = dir;
    notes.push(`isolated pi config: ${dir}`);
  }
  // The agent's own builds, microbenchmarks and profiles use the SDK its trials use: the configured venv first.
  const venv = configuredVenv(workspace, rawCfg, exists, home);
  if (venv) {
    runEnv.LOOM_VENV = venv;
    runEnv.PATH = env.PATH ? `${venv}/bin${path.delimiter}${env.PATH}` : `${venv}/bin`;
  }
  // Scratch inside the workspace's state directory (ignored by git): pi-distro's guard refuses recursive deletes outside
  // the workspace, which blocked 112 cleanups of /tmp/pkg_* in the qwen38dual lanes. An explicit TMPDIR wins.
  if (env.TMPDIR === undefined) runEnv.TMPDIR = path.join(workspace, ".loom-distro", "tmp");
  // Inside herdr, pi writes its OSC 7501 state even though herdr 0.9.5 does not answer pi's support query;
  // extensions/herdr.ts forwards it to herdr (lib/herdrstate.ts). An explicit PI_PROGRAM_STATUS wins.
  if (env.HERDR_ENV === "1" && env.PI_PROGRAM_STATUS === undefined) runEnv.PI_PROGRAM_STATUS = "1";
  if (!exists(path.join(workspace, "loom-distro.json"))) notes.push(`no loom-distro.json in ${workspace}; defaults apply (run \`loom-pi init\` to write one)`);
  const state = {};
  if (opts.budget) state.budgetMin = parseBudget(opts.budget);
  if (opts.targets) state.targets = parseTargets(opts.targets);
  return { cmd: pi, args: [...args, ...opts.piArgs], env: runEnv, cwd: workspace, state, notes, isolatedDir: runEnv.PI_CODING_AGENT_DIR };
}

/** The settings a distro-owned pi config directory starts with. Existing keys are kept. */
export function isolatedSettings(existing = {}) {
  return {
    compaction: { keepRecentTokens: 30000, ...(existing.compaction ?? {}) },
    httpIdleTimeoutMs: 3_600_000,
    ...existing,
  };
}

/** Defaults detected for a new loom-distro.json. Nothing here touches git or the GPU. */
export function detectConfig(workspace, { exists = fs.existsSync, home = os.homedir() } = {}) {
  const cfg = { workspace: "." };
  // Git snapshots must cover only the code; a workspace also holds gigabytes of models and packages.
  cfg.source = exists(path.join(workspace, "kit")) ? ["kit"] : ["."];
  for (let d = workspace; ; d = path.dirname(d)) {
    if (exists(path.join(d, ".agents", "skills"))) {
      cfg.skillsDir = path.relative(workspace, path.join(d, ".agents", "skills")) || ".agents/skills";
      break;
    }
    if (path.dirname(d) === d) break;
  }
  if (exists(path.join(home, "loom", ".venv"))) cfg.venv = "~/loom/.venv";
  if (exists(path.join(home, "loom", ".tools", "bin", "python"))) cfg.python = "~/loom/.tools/bin/python";
  cfg.agent = { location: "remote" };
  cfg.commands = {};
  cfg.budgets = { vgpr: 216, ldsBytes: 65536 };
  return cfg;
}

/* ---------------------------------------------------------------------------------------------- */

async function doLeads(opts, cwd) {
  const { loadConfig } = await import("../lib/config.ts");
  const leads = await import("../lib/leads.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const [sub, file] = opts.rest;
  if (sub === "add") {
    const update = opts.rest.includes("--update");
    const f = opts.rest.filter((x) => x !== "--update")[1];
    if (!f) throw new Error("usage: loom-pi leads add [--update] FILE");
    const raw = fs.readFileSync(f, "utf-8").trim();
    const cards = raw.startsWith("[") ? JSON.parse(raw) : raw.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
    const r = leads.addLeads(cfg.stateDir, cards, undefined, update);
    console.log(`added ${r.added.length}${r.added.length ? `: ${r.added.join(", ")}` : ""}`);
    for (const x of r.refused) console.log(`refused ${x}`);
    process.exitCode = r.refused.length ? 1 : 0;
    return;
  }
  if (sub === "link") {
    const [, id, ...labels] = opts.rest;
    if (!id || !labels.length) throw new Error("usage: loom-pi leads link LEAD-ID TRIAL...");
    const { Ledger } = await import("../lib/ledger.ts");
    const rows = new Ledger(cfg.ledgerPath).query({ kind: "variant" });
    const trials = labels.map((l) => {
      const r = rows.filter((x) => x.label === l).at(-1);
      if (!r) throw new Error(`no trial ${l} in the ledger`);
      return { label: l, kept: r.verdict === "better" || !!r.verdict?.startsWith("fix"), verdict: r.verdict };
    });
    return void console.log(leads.linkTrials(cfg.stateDir, id, trials));
  }
  if (sub === "reject") {
    const id = opts.rest[1];
    const at = opts.rest.indexOf("--reason");
    const reason = at > 0 ? opts.rest.slice(at + 1).join(" ") : "";
    if (!id || !reason) throw new Error('usage: loom-pi leads reject LEAD-ID --reason "why"');
    return void console.log(leads.rejectLead(cfg.stateDir, id, reason));
  }
  if (sub === "credits") return void console.log(leads.creditsMarkdown(cfg.stateDir) || "no lead has been tried yet");
  const all = [...leads.leadStates(cfg.stateDir).values()];
  if (!all.length) return void console.log("no leads");
  for (const s of all) console.log(`${s.status.padEnd(9)} ${s.lead.id}  ${s.lead.title}${s.trials.length ? `  [${s.trials.join(", ")}]` : ""}${s.reason ? `  (${s.reason})` : ""}`);
}

async function doScout(opts, cwd) {
  const { loadConfig } = await import("../lib/config.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const { Ledger } = await import("../lib/ledger.ts");
  const { readState } = await import("../lib/state.ts");
  const { scout } = await import("../lib/scout.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const queries = [];
  let maxSources;
  let planFirst = false;
  for (let i = 0; i < opts.rest.length; i++) {
    if (opts.rest[i] === "--query") queries.push(opts.rest[++i]);
    else if (opts.rest[i] === "--max") maxSources = Number(opts.rest[++i]);
    else if (opts.rest[i] === "--plan") planFirst = true;
    else throw new Error(`usage: loom-pi scout [--plan] [--max N] [--query TERM]...`);
  }
  // --plan: the research planner reads the run and writes the brief this run executes (lib/research.ts). If it
  // fails, the scouts plan from the profile as before, and say so.
  let brief;
  if (planFirst && cfg.research.enabled) {
    const { resolveCompanions, prepare, execute } = await import("../lib/companion.ts");
    const { parseBrief, researchQuestion, storeBrief } = await import("../lib/research.ts");
    const c = resolveCompanions(cfg)[cfg.research.companion];
    const ledger = new Ledger(cfg.ledgerPath);
    try {
      console.log(`asking ${c.name} (${c.model} ${c.effort ?? ""}) for the research brief...`);
      const prep = await prepare(defaultRunner, cfg, ledger, c, { name: c.name, question: researchQuestion(cfg, ledger) });
      const r = await execute(defaultRunner, cfg, prep);
      const p = parseBrief(r.answer, cfg);
      if (p.refused.length) console.log(`  refused: ${p.refused.join("; ")}`);
      if (p.brief) {
        brief = p.brief;
        storeBrief(cfg, brief);
        console.log(`brief ${brief.id} (${r.seconds.toFixed(0)} s):`);
        for (const s of brief.searches) console.log(`  ${s.id} [${s.lever}] ${s.question}\n     why: ${s.why}\n     terms: ${s.terms.join(", ")}${s.repos.length ? `; repos: ${s.repos.join(", ")}` : ""}${s.paths.length ? `; files: ${s.paths.join(", ")}` : ""}`);
        if (brief.avoid.length) console.log(`  avoid: ${brief.avoid.join("; ")}`);
      } else console.log("the planner gave no usable brief: planning from the profile instead");
    } catch (e) {
      console.log(`the planner failed (${e.message}): planning from the profile instead`);
    }
  }
  // The hot spots: the champion's latest profile, else the latest profile at all.
  const champ = readState(cfg.stateDir).champion?.label;
  const rows = new Ledger(cfg.ledgerPath).query({ kind: "variant" });
  const top = (rows.filter((r) => r.label === champ && r.profileTop).at(-1) ?? rows.filter((r) => r.profileTop).at(-1))?.profileTop ?? [];
  // Research the largest non-kernel opportunities too (draft acceptance, overhead, prefill gaps).
  const { opportunityMap } = await import("../lib/opportunity.ts");
  const levers = opportunityMap(cfg, new Ledger(cfg.ledgerPath)).filter((o) => o.lever !== "kernel" && o.boundPct >= 3).slice(0, 4);
  const r = await scout({ cfg, run: defaultRunner, log: (l) => console.log(l) }, top, { queries, maxSources, levers, brief });
  console.log(`${r.sources} sources, ${r.added.length} leads added, ${r.dropped.length} dropped${r.errors.length ? `, ${r.errors.length} errors:` : ""}`);
  for (const e of r.errors) console.log(`  ${e}`);
  process.exitCode = r.errors.length && !r.added.length ? 1 : 0;
}

/** Pull `--flag VALUE` and bare `--flag` options out of the rest arguments. */
function options(rest, valued, bare) {
  const out = { _: [] };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (valued.includes(a)) {
      if (rest[i + 1] === undefined) throw new Error(`${a} needs a value`);
      (out[a] ??= []).push(rest[++i]);
    } else if (bare.includes(a)) out[a] = true;
    else if (a.startsWith("--")) throw new Error(`unknown option ${a}`);
    else out._.push(a);
  }
  return out;
}

const PANE_USAGE = "usage: loom-pi pane state|read|ping TARGET [--json] [--lines N] [TEXT] | new NAME [DIR] [--herdr-workspace LABEL] [--kind loom-pi|claude [--compact-window N] [--state FILE]...] [-- ARGS] | wait TARGET [--until STATE]... [--timeout MIN] | list [PROJECT] [--json] | close TARGET | rename TARGET NAME | move TARGET WORKSPACE | keys TARGET KEY... | answer TARGET yes|no|esc | relaunch NAME [--resume] | restore [PROJECT] [--all] (TARGET: agent name or pane id)";

/** Trust a folder for the agent about to start there: its trust prompt would block the start (pi) or fail it (Claude). */
async function trustFor(kind, dir) {
  const hl = await import("../lib/herdrlaunch.ts");
  if (kind === "claude") {
    const file = path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), ".claude.json");
    if (hl.ensureClaudeTrusted(file, dir)) console.log(`trusted ${dir} for Claude Code (its folder-trust dialog blocks a start in herdr)`);
    return;
  }
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  if (hl.ensureTrusted(path.join(agentDir, "trust.json"), dir)) console.log(`trusted ${dir} for pi (its trust prompt would come before the harness loads)`);
}

/** Start a recorded agent in herdr, name it, and record where it went. Returns whether it got its name. */
async function launchAgent({ name, dir, kind, label, workspaceId, args, sessionId, env = {} }) {
  const hl = await import("../lib/herdrlaunch.ts");
  const agents = await import("../lib/agents.ts");
  await trustFor(kind, dir);
  const r = hl.startInHerdr({ name, dir, label, workspaceId, loomPi: path.join(ROOT, "bin", "loom-pi"), piArgs: args, kind, env });
  const recorded = kind === "claude" ? args.filter((a, i) => !(a === "--session-id" || args[i - 1] === "--session-id")) : args;
  agents.recordAgent(agents.registryFile(), { name, kind, project: r.label, dir, args: recorded, env: { ...env, LOOM_MAIL_ROLE: name, LOOM_MAIL_PROJECT: r.label }, ...(sessionId ? { sessionId } : {}), pane: r.pane, seenAt: new Date().toISOString() });
  console.log(`${name}: started in herdr workspace ${r.label} (${r.workspace}${r.created ? ", created" : ""}), pane ${r.pane}${kind === "loom-pi" ? `, ${args.join(" ")}` : ""}${Object.keys(env).length ? `, ${Object.entries(env).map(([k, v]) => `${k}=${v}`).join(" ")}` : ""}`);
  if (r.named || (await hl.nameAgent({ pane: r.pane, name }))) {
    console.log(`${name}: named; reach it with loom-pi pane state|ping|wait ${name}${kind === "loom-pi" ? `, mail role ${name}` : ""}`);
    return true;
  }
  console.error(`${name}: herdr has not detected the agent in ${r.pane} yet; name it once it is up: loom-pi pane rename ${r.pane} ${name}`);
  return false;
}

/** relaunch and restore: a recorded agent back in herdr, never beside a live one. Returns whether it is up and named. */
async function bringBack(mux, agents, e, view, resume) {
  const plan = agents.relaunchPlan(e, view);
  if (plan.action === "live") {
    console.log(`${e.name}: live in ${plan.pane}, not starting another (loom-pi pane close ${e.name} first to restart it)`);
    return true;
  }
  if (plan.action === "adopt") {
    await mux.renameAgent(plan.pane, e.name);
    console.log(`${e.name}: its unnamed agent in ${plan.pane} named again, not started twice`);
    return true;
  }
  if (plan.action === "ambiguous") {
    console.error(`${e.name}: several unnamed ${agents.herdrKind(e.kind)} agents in ${e.dir} (${plan.panes.join(", ")}); name the right one: loom-pi pane rename PANE ${e.name}`);
    return false;
  }
  const hl = await import("../lib/herdrlaunch.ts");
  const { args, sessionId } = hl.agentArgs({ kind: e.kind, args: agents.relaunchArgs(e, resume), dir: e.dir });
  // Its own environment again (a Claude agent's compact window and state files); the mail variables are set anew.
  // A Claude agent recorded before it had a compact window gets its folder's (or the default) now.
  let env = Object.fromEntries(Object.entries(e.env ?? {}).filter(([k]) => !k.startsWith("LOOM_MAIL_")));
  if (e.kind === "claude" && !("CLAUDE_CODE_AUTO_COMPACT_WINDOW" in env)) {
    const { loadConfig } = await import("../lib/config.ts");
    const configured = fs.existsSync(path.join(e.dir, "loom-distro.json")) ? loadConfig(e.dir).claudeAgent.autoCompactWindow : undefined;
    env = { ...hl.claudeEnv({ configured, dir: e.dir }), ...env };
  }
  return launchAgent({ name: e.name, dir: e.dir, kind: e.kind, label: e.project, args, sessionId: sessionId ?? (resume ? e.sessionId : undefined), env });
}

/**
 * loom-pi lease keep [--once] [--every MIN] [--project NAME] | install: extend the leases of machines the fleet uses
 * before they run out (lib/leases.ts), with this workspace's `leases` commands; nothing configured: nothing done.
 */
async function doLease(opts, cwd) {
  const [sub, ...more] = opts.rest;
  if (sub === "install") {
    const t = path.join(ROOT, "templates", "systemd");
    const u = "~/.config/systemd/user";
    return void console.log(
      [
        "# loom-pi lease install: run these yourself (nothing was installed); the unit runs in this folder, whose loom-distro.json has `leases`",
        `sed "s|@ROOT@|${ROOT}|g; s|@NODE_BIN@|${path.dirname(process.execPath)}|g; s|@DIR@|${cwd}|g" ${t}/loom-lease-keeper.service > ${u}/loom-lease-keeper.service`,
        `cp ${t}/loom-lease-keeper.timer ${u}/loom-lease-keeper.timer`,
        "systemctl --user daemon-reload",
        "systemctl --user enable --now loom-lease-keeper.timer",
        "journalctl --user -u loom-lease-keeper.service -n 20   # what it did",
      ].join("\n"),
    );
  }
  if (sub !== "keep") throw new Error("usage: loom-pi lease keep [--once] [--every MIN] [--project NAME] | install");
  const o = options(more, ["--every", "--project"], ["--once"]);
  const { loadConfig } = await import("../lib/config.ts");
  const lz = await import("../lib/leases.ts");
  const agents = await import("../lib/agents.ts");
  const { spawn } = await import("node:child_process");
  const run = (cmd) =>
    new Promise((resolve) => {
      const c = spawn("sh", ["-c", cmd], { stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
      let stdout = "";
      let stderr = "";
      c.stdout.on("data", (d) => (stdout += d));
      c.stderr.on("data", (d) => (stderr += d));
      c.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
      c.on("error", (e) => resolve({ code: 127, stdout, stderr: e.message }));
    });
  const pass = async () => {
    const own = loadConfig(findWorkspace(cwd));
    const project = o["--project"]?.[0];
    const cfgs = [own];
    for (const e of agents.readRegistry(agents.registryFile()).filter((x) => x.kind === "loom-pi" && (!project || x.project === project))) {
      try {
        const c = loadConfig(e.dir);
        cfgs.push(c, ...Object.values(c.tracks ?? {}).flatMap((d) => {
          try {
            return [loadConfig(d)];
          } catch {
            return [];
          }
        }));
      } catch {
        // a lane folder that is gone uses no machine
      }
    }
    const r = await lz.keepLeases({ leases: own.leases, fleet: lz.fleetMachines(cfgs), run });
    console.log(`${new Date().toISOString().slice(0, 16)} ${r.lines.join("\n  ")}`);
    return r;
  };
  if (o["--once"]) {
    if ((await pass()).failed.length) process.exitCode = 1;
    return;
  }
  const every = Number(o["--every"]?.[0] ?? 10) * 60_000;
  for (;;) {
    await pass();
    await new Promise((r) => setTimeout(r, every));
  }
}

async function doPane(opts, cwd) {
  const mux = await import("../lib/mux.ts");
  const agents = await import("../lib/agents.ts");
  const o = options(opts.rest, ["--lines", "--herdr-workspace", "--until", "--timeout", "--kind", "--compact-window", "--state"], ["--json", "--resume", "--all"]);
  const [sub, target, ...text] = o._;
  const noTarget = ["list", "restore"];
  if (!["state", "read", "ping", "new", "wait", "list", "close", "rename", "move", "keys", "answer", "relaunch", "restore"].includes(sub) || (!target && !noTarget.includes(sub))) throw new Error(PANE_USAGE);
  if (["close", "rename", "move", "keys", "answer"].includes(sub) && mux.isTmuxTarget(target)) throw new Error(`pane ${sub} needs a herdr agent (name or pane id), not a tmux pane`);
  if (sub === "new") {
    // An agent in herdr, named: a tab NAME in the caller's herdr workspace, else --herdr-workspace LABEL, else (outside
    // herdr) the workspace directory's parent's name. Recorded in the agent registry for list, relaunch and restore.
    const hl = await import("../lib/herdrlaunch.ts");
    const { loadConfig } = await import("../lib/config.ts");
    const dir = findWorkspace(path.resolve(cwd, text[0] ?? "."));
    const kind = o["--kind"]?.[0] ?? "loom-pi";
    if (!["loom-pi", "claude"].includes(kind)) throw new Error("--kind is loom-pi (default) or claude");
    if (kind !== "claude" && (o["--compact-window"] || o["--state"])) throw new Error("--compact-window and --state are for --kind claude");
    const cfg = kind === "loom-pi" ? loadConfig(dir) : undefined;
    const { args, sessionId } = hl.agentArgs({ kind, args: opts.piArgs, piModel: cfg?.piModel, thinking: cfg?.thinking, dir });
    // A Claude agent's folder need not be a loom workspace (overseers share ~/Projects/loom): its config only when there.
    const configured = kind === "claude" && fs.existsSync(path.join(dir, "loom-distro.json")) ? loadConfig(dir).claudeAgent.autoCompactWindow : undefined;
    const env = kind === "claude" ? hl.claudeEnv({ flag: o["--compact-window"]?.[0], configured, state: o["--state"], dir }) : {};
    const label = o["--herdr-workspace"]?.[0];
    const workspaceId = label ? undefined : process.env.HERDR_WORKSPACE_ID;
    if (!(await launchAgent({ name: target, dir, kind, label: label ?? path.basename(path.dirname(dir)), workspaceId, args, sessionId, env }))) process.exitCode = 1;
    return;
  }
  if (sub === "list") {
    const view = await mux.herdrView();
    const rows = agents.agentRows(agents.reconcile(agents.registryFile(), view), view, target);
    if (o["--json"]) return void console.log(JSON.stringify(rows));
    const w = (k) => Math.max(...rows.map((r) => r[k].length), 0);
    const [n, p, q, s] = [w("name"), w("project"), w("pane"), w("state")];
    for (const r of rows) console.log(`${r.name.padEnd(n)}  ${r.project.padEnd(p)}  ${r.pane.padEnd(q)}  ${r.state.padEnd(s)}  ${r.cwd}`);
    if (!rows.length) console.log(target ? `no agents in ${target}` : "no agents");
    return;
  }
  if (sub === "close") {
    // A deliberate close: the agent is forgotten too, so restore does not bring it back. A gone agent is only forgotten.
    const file = agents.registryFile();
    const live = (await mux.herdrView()).agents.find((a) => a.name === target || a.pane_id === target);
    if (!live && !mux.isHerdrPaneId(target)) {
      if (agents.forgetAgent(file, target)) return void console.log(`${target}: not live; forgotten (restore will not start it)`);
      throw new Error(`herdr: no agent named ${target}`);
    }
    const pane = await mux.closePane(target);
    const forgot = live?.name && agents.forgetAgent(file, live.name);
    return void console.log(`closed ${target} (${pane})${forgot ? `; ${live.name} forgotten` : ""}`);
  }
  if (sub === "rename") {
    const name = text[0];
    if (!name) throw new Error("usage: loom-pi pane rename TARGET NAME");
    const was = (await mux.herdrView()).agents.find((a) => a.name === target || a.pane_id === target)?.name;
    const pane = await mux.renameAgent(target, name);
    const file = agents.registryFile();
    const old = was && was !== name ? agents.readRegistry(file).find((e) => e.name === was) : undefined;
    if (old) {
      agents.forgetAgent(file, old.name);
      agents.recordAgent(file, { ...old, name, pane });
    }
    return void console.log(`${pane} is ${name}${old ? ` (was ${old.name}; its mail role stays ${old.env.LOOM_MAIL_ROLE ?? old.name} until it is relaunched)` : ""}`);
  }
  if (sub === "move") {
    if (!text[0]) throw new Error("usage: loom-pi pane move TARGET WORKSPACE");
    const r = await mux.movePane(target, text[0]);
    agents.reconcile(agents.registryFile(), await mux.herdrView());
    return void console.log(`${target}: now ${r.pane} in herdr workspace ${r.workspace}${r.created ? " (created)" : ""}`);
  }
  if (sub === "keys") {
    if (!text.length) throw new Error("usage: loom-pi pane keys TARGET KEY... (e.g. ctrl+c, esc, enter, down; tmux C-c/Escape/Enter work too)");
    const r = await mux.sendKeys(target, text);
    return void console.log(`${r.pane}: pressed ${r.keys.join(" ")}`);
  }
  if (sub === "answer") {
    if (!["yes", "no", "esc"].includes(text[0])) throw new Error("usage: loom-pi pane answer TARGET yes|no|esc");
    const r = await mux.answerDialog(target, text[0]);
    return void console.log(`${r.pane}: answered ${r.option} (${r.keys.join(" ")})`);
  }
  if (sub === "relaunch" || sub === "restore") {
    const view = await mux.herdrView();
    const entries = agents.reconcile(agents.registryFile(), view);
    let todo;
    if (sub === "relaunch") {
      const e = entries.find((x) => x.name === target);
      if (!e) throw new Error(`${target} is not in the agent registry (${agents.registryFile()}): agents started with loom-pi pane new are; start it with that`);
      todo = [e];
    } else {
      // Without --all: the caller's own herdr workspace (its project).
      const here = view.workspaces.find((w) => w.workspace_id === process.env.HERDR_WORKSPACE_ID)?.label;
      if (!o["--all"] && !target && !here) throw new Error("loom-pi pane restore: not in a herdr workspace; say --all, or run it from the project's workspace");
      todo = entries.filter((e) => o["--all"] || e.project === (target ?? here));
      if (!todo.length) return void console.log("nothing recorded to restore");
    }
    let ok = true;
    // restore resumes each agent's session: it is for bringing a fleet back after an OOM or a herdr restart.
    for (const e of todo) ok = (await bringBack(mux, agents, e, await mux.herdrView(), sub === "restore" || !!o["--resume"])) && ok;
    if (!ok) process.exitCode = 1;
    return;
  }
  if (sub === "wait") {
    // herdr's own wait on the agent's state (default: idle, done or blocked), instead of polling a screen.
    if (mux.isTmuxTarget(target)) throw new Error("pane wait needs a herdr agent (name or pane id), not a tmux pane");
    const args = ["agent", "wait", target, ...(o["--until"] ?? []).flatMap((u) => ["--until", u]), ...(o["--timeout"] ? ["--timeout", String(Math.round(Number(o["--timeout"][0]) * 60_000))] : [])];
    const r = spawnSync("herdr", args, { encoding: "utf-8" });
    process.stdout.write(r.stdout);
    process.stderr.write(r.stderr);
    process.exitCode = r.status ?? 1;
    return;
  }
  if (sub === "read") return void console.log((await mux.readPane(target, o["--lines"] ? Number(o["--lines"][0]) : undefined)).replace(/\n$/, ""));
  if (sub === "state") {
    const s = await mux.paneStatus(target);
    if (o["--json"]) return void console.log(JSON.stringify(s));
    const draft = s.draft === undefined ? "no input box" : s.draft ? `draft: ${s.draft.slice(0, 60)}` : "input empty";
    return void console.log(`${s.pane} ${s.agent ?? "(no agent)"}: ${s.state}${s.state === "working" ? "" : `, ${draft}`}`);
  }
  const msg = text.join(" ").trim();
  if (!msg) throw new Error("usage: loom-pi pane ping TARGET TEXT");
  const r = await mux.pingAgent(target, msg);
  if (r.sent) console.log(`sent to ${target}`);
  else if (r.busy) console.log(r.note);
  else {
    console.error(r.error);
    process.exitCode = 1;
  }
}

async function doTell(opts, cwd) {
  const { loadConfig } = await import("../lib/config.ts");
  const inbox = await import("../lib/inbox.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const o = options(opts.rest, [], ["--now", "--next", "--after", "--wake", "--rule"]);
  const msg = o._.join(" ").trim();
  if (!msg) throw new Error("usage: loom-pi tell [--now | --next | --after | --wake | --rule] TEXT");
  if (o["--rule"]) {
    inbox.addRule(cfg.stateDir, msg);
    inbox.post(cfg.stateDir, `New standing rule (it stays in force, and is kept in every compaction summary): ${msg}`, { when: "now" });
    return void console.log("rule added; the agent gets it at its next turn boundary");
  }
  // Default wake: an overseer's untagged note woke an idle lane at once (2026-12-06..10: 45 cold re-sends from tells).
  const when = o["--now"] ? "now" : o["--after"] ? "after" : o["--next"] ? "next" : "wake";
  inbox.post(cfg.stateDir, msg, { when });
  console.log({ now: "queued for the next turn boundary", next: "queued for when the current run ends", after: "queued for when the current queue item is finished", wake: "queued for the agent's next wake-up (at once if it is running or waiting on nothing)" }[when]);
}

async function doQueue(opts, cwd) {
  const { loadConfig } = await import("../lib/config.ts");
  const q = await import("../lib/workqueue.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const o = options(opts.rest, ["--detail", "--at", "--goal", "--metric", "--target", "--constraints", "--bound"], []);
  const [sub, ...args] = o._;
  if (sub === "add") {
    const goal = Object.fromEntries(["goal", "metric", "target", "constraints", "bound"].flatMap((k) => (o[`--${k}`] ? [[k, o[`--${k}`][0]]] : [])));
    const it = q.addItem(cfg.stateDir, args.join(" "), { detail: o["--detail"]?.[0], at: o["--at"] ? Number(o["--at"][0]) - 1 : undefined, refuseRecipes: cfg.queue.refuseRecipes, ...goal });
    console.log(`added ${it.id}`);
  } else if (sub === "move") q.moveItem(cfg.stateDir, args[0], Number(args[1]) - 1);
  else if (sub === "drop") q.dropItem(cfg.stateDir, args[0]);
  else if (sub === "reopen") q.reopenItem(cfg.stateDir, args[0]);
  else if (sub) throw new Error("usage: loom-pi queue [add TITLE [--detail TEXT] [--goal TEXT] [--metric M --target T] [--constraints TEXT] [--bound TEXT] [--at N] | move ID N | drop ID | reopen ID]");
  const list = q.formatQueue(q.items(cfg.stateDir), { detail: true });
  console.log(list.length ? list.join("\n") : "the queue is empty");
}

async function doEvents(opts, cwd) {
  const { loadConfig } = await import("../lib/config.ts");
  const ev = await import("../lib/events.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const o = options(opts.rest, ["--from", "--type", "--timeout"], ["--wait", "--json"]);
  const types = o["--type"] ?? [];
  const show = (list) => {
    for (const e of list) console.log(o["--json"] ? JSON.stringify(e) : ev.formatEvent(e));
  };
  if (o["--wait"]) {
    // From the given index, else from now: a watcher passes back the index after the last event it handled.
    const from = o["--from"] ? Number(o["--from"][0]) : ev.eventCursor(cfg.stateDir);
    const got = await ev.waitEvents(cfg.stateDir, from, { types, timeoutMs: Number(o["--timeout"]?.[0] ?? 60) * 60_000 });
    show(got);
    if (!got.length) console.log(`no event within ${o["--timeout"]?.[0] ?? 60} min (next index ${from})`);
    process.exitCode = got.length ? 0 : 2;
    return;
  }
  const all = ev.readEvents(cfg.stateDir, Number(o["--from"]?.[0] ?? 0)).filter((e) => !types.length || types.includes(e.type));
  show(o["--from"] ? all : all.slice(-20));
}

async function doRelease(opts, cwd) {
  const { loadConfig, fillTemplate } = await import("../lib/config.ts");
  const { release } = await import("../lib/release.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const o = options(opts.rest, ["--label", "--pkg"], ["--approved"]);
  const r = await release(cfg, o._[0], { approved: !!o["--approved"], ...(o["--label"] ? { label: o["--label"].at(-1), pkg: o["--pkg"]?.at(-1) } : {}) });
  console.log(r.text);
  process.exitCode = r.ok ? 0 : 1;
}

async function loadLib() {
  const cfgMod = await import("../lib/config.ts");
  const stateMod = await import("../lib/state.ts");
  return { ...cfgMod, ...stateMod };
}

/** How this session was started, so `loom-pi resume` can start it again (model and lasting flags only). */
function recordLaunch(lib, workspace, argv, opts) {
  const pick = (flag) => {
    const i = opts.piArgs.indexOf(flag);
    return i >= 0 ? opts.piArgs[i + 1] : undefined;
  };
  // Not --budget or --targets: a relaunch must not restart the budget clock.
  const keep = [];
  const pre = argv.indexOf("--") >= 0 ? argv.slice(0, argv.indexOf("--")) : argv;
  for (let i = 0; i < pre.length; i++) {
    if (["--agent", "--companion"].includes(pre[i])) keep.push(pre[i], pre[++i]);
    else if (["--isolated", "--copy-models"].includes(pre[i])) keep.push(pre[i]);
  }
  const cfg = lib.loadConfig(workspace);
  lib.updateState(cfg.stateDir, (s) => {
    s.launch = { dir: workspace, launcherArgs: keep, model: pick("--model"), thinking: pick("--thinking") };
  });
}

async function doPauseResume(opts, cwd) {
  const { loadConfig } = await import("../lib/config.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const { Git } = await import("../lib/git.ts");
  const { JobStore } = await import("../lib/jobs.ts");
  const { systemProbe } = await import("../lib/gpu.ts");
  const { readState } = await import("../lib/state.ts");
  const pause = await import("../lib/pause.ts");
  const cfg = loadConfig(findWorkspace(cwd));
  const git = new Git(defaultRunner, cfg.workspace, cfg.source);
  const store = new JobStore(path.join(cfg.stateDir, "jobs"));
  const o = options(opts.rest, ["--reason"], ["--now", "--force", "--skip-checks"]);
  if (opts.cmd === "pause") return void console.log(await pause.pauseRun(cfg, { run: defaultRunner, git, store }, { now: !!o["--now"], reason: o["--reason"]?.[0] ?? (o._.join(" ") || undefined) }));
  const startRunner = () => pause.startRunners(cfg, store);
  const r = await pause.resumeRun(cfg, { run: defaultRunner, git, store, probe: systemProbe(cfg, defaultRunner), startRunner }, { force: !!o["--force"], skipChecks: !!o["--skip-checks"] });
  console.log(r.text);
  if (!r.resumed) return void (process.exitCode = 1);
  if (!r.relaunch) return;
  const l = readState(cfg.stateDir).launch;
  if (!l) return void console.log("No recorded launch: start the session yourself (loom-pi <workspace> -- --continue ...).");
  const args = [path.join(ROOT, "scripts", "launch.mjs"), l.dir, ...l.launcherArgs, "--", ...(l.model ? ["--model", l.model] : []), ...(l.thinking ? ["--thinking", l.thinking] : []), "--continue"];
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", ...args], { cwd: l.dir, stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
}

function applyState(lib, workspace, state) {
  if (!state.budgetMin && !state.targets) return;
  const cfg = lib.loadConfig(workspace);
  lib.updateState(cfg.stateDir, (s) => {
    if (state.budgetMin) s.budget = { startedAt: new Date().toISOString(), totalMin: state.budgetMin };
    if (state.targets) s.targets = state.targets;
  });
}

async function doInitFrom(opts, cwd) {
  // loom-pi init [DIR] --from TEMPLATE_WS --package PKG: a second workspace's starter config (lib/initws.ts).
  const r = opts.rest;
  const arg = (f) => (r.includes(f) ? r[r.indexOf(f) + 1] : undefined);
  const from = path.resolve(cwd, arg("--from"));
  const pkgDir = arg("--package") ? path.resolve(cwd, arg("--package")) : undefined;
  const ws = path.resolve(cwd, r.find((x, k) => !x.startsWith("--") && !["--from", "--package"].includes(r[k - 1])) ?? ".");
  const { starterConfig } = await import("../lib/initws.ts");
  const { loadConfig } = await import("../lib/config.ts");
  const raw = JSON.parse(fs.readFileSync(path.join(from, "loom-distro.json"), "utf-8"));
  const read = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : undefined);
  const pkg = pkgDir ? { dir: pkgDir, llmConfig: read(path.join(pkgDir, "llm_config.json")) ?? {}, info: read(path.join(pkgDir, "info.json")) } : undefined;
  const { config, todo } = starterConfig({ workspace: ws, from: { workspace: from, raw, stateDir: loadConfig(from).locks.root }, pkg });
  const file = path.join(ws, fs.existsSync(path.join(ws, "loom-distro.json")) ? "loom-distro.starter.json" : "loom-distro.json");
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`);
  console.log(`wrote ${file} (model ${config.model}; locks shared with ${path.basename(from)}; autoRelease off)\nTo fill in before the first trial:\n${todo.map((t) => `  - ${t}`).join("\n")}`);
  await writePiSettings(ws);
}

/**
 * Before every start: a global pi-cached-compaction left on in this workspace replaces the harness's compaction summary
 * (the handoff the agent resumes from). The qwen38dual lanes had a .pi/settings.json written without the pin and logged
 * that incident on every compaction (2026-12-03..05), so the launcher writes the pin itself, as init does.
 */
async function ensureCompactionOwner(ws, agentDir) {
  const { cachedCompactionLeftOn } = await import("../lib/initws.ts");
  const read = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : undefined);
  let left = [];
  try {
    left = cachedCompactionLeftOn(read(path.join(agentDir, "settings.json")), read(path.join(ws, ".pi", "settings.json")));
  } catch (e) {
    return void console.error(`loom-pi: could not check the compaction owner: ${e.message}`);
  }
  if (!left.length) return;
  console.error(`loom-pi: ${left.join(", ")} was on in this workspace (its summary would replace the harness's handoff); turning it off here:`);
  await writePiSettings(ws, agentDir);
}

async function writePiSettings(ws, agentDir = process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent")) {
  // .pi/settings.json: the global pi-cached-compaction off in this project (its summary would replace the harness's
  // handoff) and the mail extension; an existing file is merged, not replaced.
  const { piProjectSettings } = await import("../lib/initws.ts");
  const read = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : undefined);
  const file = path.join(ws, ".pi", "settings.json");
  const next = piProjectSettings(read(path.join(agentDir, "settings.json")), read(file), ROOT);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`);
  console.log(`wrote ${file} (pi-cached-compaction off in this project; mail extension)`);
}

/**
 * Before a lane starts: the user's interactive global extensions off in this workspace (lane.globalExtensions,
 * lib/laneisolation.ts), as autoload:false entries merged into .pi/settings.json. Only entries an earlier launch wrote
 * (recorded in <stateDir>/lane-pi-settings.json) are replaced; the rest of the file stays as it is.
 */
export function ensureLaneIsolation(ws, agentDir, lane, { stateDir = path.join(ws, ".loom-distro"), home = os.homedir(), log = (m) => console.error(m) } = {}) {
  const read = (f) => (fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf-8")) : undefined);
  const file = path.join(ws, ".pi", "settings.json");
  const ownedFile = path.join(stateDir, "lane-pi-settings.json");
  let r;
  try {
    r = laneSettings(read(path.join(agentDir, "settings.json")), read(file), lane, { agentDir, projectPiDir: path.dirname(file), owned: read(ownedFile)?.owned ?? [], home });
  } catch (e) {
    return void log(`loom-pi: could not apply lane.globalExtensions: ${e.message}`);
  }
  if (r.changed) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${JSON.stringify(r.settings, null, 2)}\n`);
    log(`loom-pi: ${file}: ${r.owned.length ? `global extensions off for this lane: ${r.owned.join(", ")}` : "lane entries removed"} (lane.globalExtensions ${lane.globalExtensions})`);
  }
  fs.mkdirSync(path.dirname(ownedFile), { recursive: true });
  fs.writeFileSync(ownedFile, `${JSON.stringify({ owned: r.owned }, null, 2)}\n`);
  const left = laneConflicts(read(path.join(agentDir, "settings.json")), r.settings, lane, { agentDir, projectPiDir: path.dirname(file), owned: r.owned, home });
  if (left.length) log(`loom-pi: WARNING: this lane loads ${left.join("; ")} (loom-pi doctor: lane extensions)`);
  return r;
}

async function doInit(opts, cwd) {
  if (opts.rest.includes("--from")) return doInitFrom(opts, cwd);
  const file = path.join(cwd, "loom-distro.json");
  if (fs.existsSync(file)) {
    console.log(`${file} already exists; not changing it`);
  } else {
    fs.writeFileSync(file, JSON.stringify(detectConfig(cwd), null, 2) + "\n");
    console.log(`wrote ${file}\nFill in "commands" (build, perf, gate, unit, compile, finish): see config/loom-distro.example.json`);
  }
  await writePiSettings(cwd);
  if (opts.git) {
    const r = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd });
    if (r.status !== 0) spawnSync("git", ["init", "-q"], { cwd, stdio: "inherit" });
    const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd, encoding: "utf-8" }).stdout.trim();
    const exclude = path.resolve(cwd, gitDir, "info", "exclude");
    fs.mkdirSync(path.dirname(exclude), { recursive: true });
    const cur = fs.existsSync(exclude) ? fs.readFileSync(exclude, "utf-8") : "";
    const want = [".loom-distro/", "__pycache__/", "*.pyc"].filter((p) => !cur.split("\n").includes(p));
    if (want.length) fs.appendFileSync(exclude, `${cur && !cur.endsWith("\n") ? "\n" : ""}${want.join("\n")}\n`);
    console.log("git ready: .loom-distro/ is excluded locally (nothing committed)");
  }
}

async function doHeadless(opts, cwd) {
  const lib = await loadLib();
  const { buildTaskPrompt, runTask } = await import("../lib/driver.ts");
  const { buildSummary } = await import("../lib/compaction.ts");
  const { Ledger } = await import("../lib/ledger.ts");
  const taskArg = opts.rest.join(" ").trim();
  if (!taskArg) throw new Error("headless needs a task: loom-pi headless \"optimize decode\" or @task.md");
  const task = taskArg.startsWith("@") ? fs.readFileSync(path.resolve(cwd, taskArg.slice(1)), "utf-8") : taskArg;
  const p = plan({ ...opts, piArgs: opts.piArgs }, process.env, cwd);
  const cfg = lib.loadConfig(p.cwd);
  applyState(lib, p.cwd, p.state);
  const state = lib.readState(cfg.stateDir);
  const ledger = new Ledger(cfg.ledgerPath);
  const orientation = buildSummary({
    userMessages: [],
    ledger,
    champion: state.champion ? { label: state.champion.label, metrics: state.champion.metrics } : undefined,
    targets: state.targets,
    budget: state.budget ? { leftMin: lib.budgetLeftMin(state), totalMin: state.budget.totalMin } : undefined,
    includeHandoff: true,
    maxChars: 12000,
  });
  const totalMin = state.budget?.totalMin;
  const sessionDir = path.join(cfg.stateDir, "sessions");
  fs.mkdirSync(sessionDir, { recursive: true });
  await ensureCompactionOwner(p.cwd, p.env.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"));
  const r = await runTask({
    cmd: p.cmd,
    cwd: p.cwd,
    env: { ...p.env, LOOM_DISTRO_HEADLESS: "1", PI_OFFLINE: process.env.PI_OFFLINE },
    baseArgs: ["--mode", "json", "--session-dir", sessionDir, ...p.args],
    prompt: buildTaskPrompt(task, orientation),
    deadlineMs: totalMin ? (totalMin * 1.5 + 60) * 60000 : undefined,
    log: (m) => console.error(`loom-pi: ${m}`),
    onEvent: (e) => {
      if (e.type === "tool_execution_start") console.error(`  ${e.toolName}: ${String(e.args?.command ?? e.args?.path ?? e.args?.lever ?? "").split("\n")[0].slice(0, 110)}`);
    },
  });
  ledger.append({ kind: "task", label: "headless", verdict: r.status, text: String(r.result?.summary ?? "").slice(0, 400), metrics: { sessions: r.sessions, tool_calls: r.toolCalls, output_tokens: r.outputTokens, seconds: Math.round(r.seconds) } });
  console.log(JSON.stringify(r));
  process.exitCode = r.status === "ok" ? 0 : r.status === "failed" || r.status === "stopped" ? 1 : 3;
}

async function doDoctor(cwd) {
  const { loadConfig } = await loadLib();
  const { runDoctor, formatDoctor } = await import("../lib/doctor.ts");
  const workspace = findWorkspace(cwd);
  const checks = await runDoctor(loadConfig(workspace), { pi: resolvePi(process.env), root: ROOT });
  console.log(formatDoctor(checks));
  process.exitCode = checks.some((c) => c.level === "fail") ? 1 : 0;
}

function latestSession(cwd) {
  const dir = path.join(process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent"), "sessions", `--${cwd.replace(/^\//, "").replace(/\//g, "-")}--`);
  try {
    const files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(dir, f));
    return files.sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0];
  } catch {
    return undefined;
  }
}

export async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) return void console.log(HELP);
  const cwd = process.cwd();
  if (opts.cmd === "init") return doInit(opts, cwd);
  if (opts.cmd === "headless") return doHeadless(opts, cwd);
  if (opts.cmd === "doctor") return doDoctor(cwd);
  if (opts.cmd === "leads") return doLeads(opts, cwd);
  if (opts.cmd === "scout") return doScout(opts, cwd);
  if (opts.cmd === "tell") return doTell(opts, cwd);
  if (opts.cmd === "pane") return doPane(opts, cwd);
  if (opts.cmd === "queue") return doQueue(opts, cwd);
  if (opts.cmd === "events") return doEvents(opts, cwd);
  if (opts.cmd === "release") return doRelease(opts, cwd);
  if (opts.cmd === "pause" || opts.cmd === "resume") return doPauseResume(opts, cwd);
  if (opts.cmd === "rank") {
    const { loadConfig } = await import("../lib/config.ts");
    const { defaultRunner } = await import("../lib/exec.ts");
    const { Ledger } = await import("../lib/ledger.ts");
    const { readState } = await import("../lib/state.ts");
    const { resolveCompanions, prepare, execute } = await import("../lib/companion.ts");
    const { rankCandidates, formatCandidates } = await import("../lib/creativity.ts");
    const { opportunityMap, formatOpportunities } = await import("../lib/opportunity.ts");
    const { calibration, rankerQuestion, storeForecasts } = await import("../lib/ranker.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const ledger = new Ledger(cfg.ledgerPath);
    const champ = readState(cfg.stateDir).champion?.label;
    const map = opportunityMap(cfg, ledger);
    console.log(formatOpportunities(map, 10));
    const cands = rankCandidates(cfg.stateDir, ledger, cfg, champ).slice(0, cfg.ranker.maxCandidates);
    if (!cands.length) return void console.log("No open leads or untried ideas to rank.");
    const c = resolveCompanions(cfg)[cfg.ranker.companion];
    console.log(`\nasking ${c.name} (${c.model} ${c.effort ?? ""}) to forecast ${cands.length} candidates...`);
    const prep = await prepare(defaultRunner, cfg, ledger, c, { name: c.name, question: rankerQuestion(cfg, ledger, map, cands, calibration(ledger, cfg.stateDir)) });
    const r = await execute(defaultRunner, cfg, prep);
    const st = storeForecasts(cfg.stateDir, r.answer, new Set(cands.map((x) => x.id)));
    console.log(`forecast ${st.stored.length} of ${cands.length}${st.refused.length ? `; refused: ${st.refused.join("; ")}` : ""} (${r.seconds.toFixed(0)} s)\n`);
    return void console.log(formatCandidates(rankCandidates(cfg.stateDir, ledger, cfg, champ), 12));
  }
  if (opts.cmd === "digest") {
    const { loadConfig } = await import("../lib/config.ts");
    const dg = await import("../lib/digest.ts");
    // --wait takes an optional number: the old `--wait MIN` is the heartbeat.
    const rest = [...opts.rest];
    const wi = rest.indexOf("--wait");
    const waitMin = wi >= 0 && /^\d+(\.\d+)?$/.test(rest[wi + 1] ?? "") ? Number(rest.splice(wi + 1, 1)[0]) : undefined;
    const o = options(rest, ["--memo", "--every", "--heartbeat", "--project"], ["--changed", "--wait"]);
    const wait = !!o["--wait"];
    const project = o["--project"]?.[0];
    const memoFile = dg.memoPath(path.join(os.homedir(), ".cache", "loom-harness"), { memo: o["--memo"]?.[0], role: process.env.LOOM_MAIL_ROLE, mode: wait ? "wait" : "changed" });
    const dirs = o._.map((d) => path.resolve(cwd, d));
    if (project) {
      const agents = await import("../lib/agents.ts");
      const tracksOf = (d) => {
        try {
          return Object.values(loadConfig(findWorkspace(d)).tracks ?? {});
        } catch {
          return [];
        }
      };
      const found = dg.projectWorkspaces(agents.readRegistry(agents.registryFile()), project, tracksOf);
      if (!found.length && !dirs.length) throw new Error(`no registered loom-pi agents in project ${project} (loom-pi pane list ${project}); name the workspaces instead`);
      dirs.push(...found);
    }
    // A workspace that no longer loads (a lane folder removed) is named, not fatal.
    const cfgs = [];
    for (const d of [...new Set(dirs.length ? dirs : [cwd])]) {
      try {
        cfgs.push(loadConfig(findWorkspace(d)));
      } catch (e) {
        console.error(`digest: skipping ${d}: ${e.message}`);
      }
    }
    if (!cfgs.length) throw new Error("no workspace to look at: name workspaces or --project NAME");
    const paneStatus = async (p) => (await import("../lib/mux.ts")).paneStatus(p);
    if (!wait) {
      const changed = !!o["--changed"];
      const memo = dg.readMemo(memoFile);
      // A dialog in a lane's pane (lib/mux.ts paneStatus), where its session said which pane it is in.
      const panes = await dg.paneStates(cfgs, paneStatus);
      const ds = cfgs.map((c) => dg.workspaceDigest(c.workspace, c.stateDir, memo[c.workspace]?.eventIndex, Date.now(), { ...dg.digestOptions(c), pane: panes[c.workspace] }));
      const r = dg.formatDigest(ds, memo, changed);
      // Only --changed moves the memo: a plain look does not hide changes from the next scheduled check.
      if (changed) dg.writeMemo(memoFile, r.memo);
      return void console.log(r.text);
    }
    const { mailRoot } = await import("../lib/mail.ts");
    const root = mailRoot(project ? { ...process.env, LOOM_MAIL_PROJECT: project } : process.env);
    const roles = ["overseer", ...(process.env.LOOM_MAIL_ROLE ? [process.env.LOOM_MAIL_ROLE] : [])];
    const r = await dg.waitDigest({ cfgs, memoFile, mail: { root, roles }, heartbeatMs: Number(o["--heartbeat"]?.[0] ?? waitMin ?? 180) * 60_000, everyMs: Number(o["--every"]?.[0] ?? 60) * 1000, paneStatus });
    return void console.log(r.text);
  }
  if (opts.cmd === "lease") return doLease(opts, cwd);
  if (opts.cmd === "overseer") {
    // loom-pi overseer install-hooks DIR [--state FILE]...: print the Claude Code hook that re-reads the state (lib/overseerstate.ts).
    const [sub, ...more] = opts.rest;
    if (sub !== "install-hooks") throw new Error("usage: loom-pi overseer install-hooks DIR [--state FILE]...");
    const o = options(more, ["--state"], []);
    const dir = path.resolve(cwd, o._[0] ?? ".");
    const files = o["--state"] ?? ["OVERSEER.md", "OVERSEER_STATE.md"];
    const { installHooksText } = await import("../lib/overseerstate.ts");
    let existing;
    try {
      existing = fs.readFileSync(path.join(dir, ".claude", "settings.json"), "utf-8");
    } catch {
      existing = undefined;
    }
    console.log(installHooksText(dir, files, existing).join("\n"));
    for (const f of files.map((f) => path.resolve(dir, f)).filter((f) => path.basename(f).endsWith("STATE.md") && !fs.existsSync(f)))
      console.log(`# ${f} does not exist yet: start it from ${path.join(ROOT, "templates", "overseer", "OVERSEER_STATE.md")}`);
    return;
  }
  if (opts.cmd === "status") {
    const { loadConfig } = await import("../lib/config.ts");
    const { dashboard } = await import("../lib/dashboard.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const i = opts.rest.indexOf("--watch");
    if (i < 0) return void console.log(dashboard(cfg));
    const every = Number(opts.rest[i + 1] ?? 10) * 1000;
    for (;;) {
      process.stdout.write("\x1b[2J\x1b[H" + dashboard(cfg) + `\n\n(refreshing every ${every / 1000} s; Ctrl+C to stop)\n`);
      await new Promise((r) => setTimeout(r, every));
    }
  }
  if (opts.cmd === "options") {
    const { loadConfig } = await import("../lib/config.ts");
    const { sdkVersion } = await import("../lib/conditions.ts");
    const O = await import("../lib/options.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const sdk = sdkVersion(cfg.venv);
    if (opts.rest[0] === "verdict") {
      const [, flag, verdict, ...why] = opts.rest;
      if (!flag || !verdict) throw new Error(`usage: loom-pi options verdict FLAG ${O.VERDICTS.join("|")} "why"`);
      const r = O.recordVerdict(cfg.stateDir, flag.replace(/^--/, ""), verdict, why.join(" "), sdk);
      return void console.log(`--${flag.replace(/^--/, "")}: ${r.verdict} (${r.why})${sdk ? ` [SDK ${sdk}]` : ""}`);
    }
    let flags = O.cachedFlags(cfg.stateDir, sdk);
    if (!flags) {
      const { defaultRunner } = await import("../lib/exec.ts");
      const { localEnv } = await import("../lib/platform.ts");
      const r = await defaultRunner("loom-serve", ["--help=all"], { cwd: cfg.workspace, env: { ...process.env, ...localEnv(cfg) }, timeoutMs: 60_000 });
      flags = O.cacheHelp(cfg.stateDir, sdk, `${r.stdout}\n${r.stderr}`);
    }
    const set = O.flagsNamed(O.workspaceTexts(cfg));
    return void console.log(O.formatInventory(O.inventory(flags, set, O.readVerdicts(cfg.stateDir), sdk), flags.filter((f) => set.has(f.flag)).length));
  }
  if (opts.cmd === "targets") {
    const { loadConfig } = await import("../lib/config.ts");
    const { updateState } = await import("../lib/state.ts");
    const t = parseTargets(opts.rest.join(","));
    if (!Object.keys(t).length) throw new Error("usage: loom-pi targets name=value,...");
    updateState(loadConfig(findWorkspace(cwd)).stateDir, (s) => {
      s.targets = { ...(s.targets ?? {}), ...t };
    });
    return void console.log(`targets: ${Object.entries(t).map(([k, v]) => `${k}=${v}`).join(", ")}`);
  }
  if (opts.cmd === "research") {
    const { loadConfig } = await import("../lib/config.ts");
    const R = await import("../lib/researchround.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const o = options(opts.rest, ["--question"], ["--once"]);
    if (o["--question"]) {
      // The question is every word after --question (unquoted words arrive as positional arguments).
      R.askResearch(cfg, [...o["--question"], ...o._].join(" "), "user");
      if (!o["--once"]) return void console.log(`question recorded for the next research round${cfg.researchRounds.enabled ? "" : " (research rounds are off: researchRounds.enabled)"}`);
    }
    if (!cfg.researchRounds.enabled) throw new Error("research rounds are off: set researchRounds.enabled in loom-distro.json");
    if (o["--once"]) {
      const { defaultRunner } = await import("../lib/exec.ts");
      const r = await R.roundOnce({ cfg, run: defaultRunner, force: true });
      return void console.log(`${r.why}${r.entries ? `: ${r.entries.length} entr${r.entries.length === 1 ? "y" : "ies"} added to ${cfg.researchRounds.knowledge}${r.entries.length ? ` (${r.entries.map((e) => e.title).join("; ")})` : ""}` : ""}${r.refused?.length ? `\nrefused: ${r.refused.join("\n  ")}` : ""}`);
    }
    const { JobStore } = await import("../lib/jobs.ts");
    const store = new JobStore(path.join(cfg.stateDir, "jobs"));
    if (store.status("supervise-research")?.state === "running") return void console.log("research rounds are already scheduled");
    const m = store.start({ name: "supervise-research", cmd: `node --disable-warning=ExperimentalWarning "${path.join(ROOT, "scripts", "research-rounds.mjs")}" "${cfg.workspace}"`, cwd: cfg.workspace });
    return void console.log(`research rounds scheduled (pid ${m.pid}; every ${cfg.researchRounds.everyH} h, or for a question); log: ${path.join(cfg.stateDir, "research-rounds.log")}`);
  }
  if (opts.cmd === "devlab") {
    const { loadConfig } = await import("../lib/config.ts");
    const { canDispatchDevlab, summarizeQueueWait } = await import("../lib/devlab.ts");
    const { loadDevlabRuns, loadWaitStats } = await import("../lib/devlabstore.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const [sub] = opts.rest;
    const runs = loadDevlabRuns(cfg.stateDir);
    if (!sub || sub === "status") {
      const cap = canDispatchDevlab(runs, 1, cfg.devlab.maxRunningJobs, cfg.devlab.maxQueuedJobs);
      const samples = [...loadWaitStats(cfg.stateDir), ...runs.flatMap((r) => r.queueSamples ?? [])];
      const stats = summarizeQueueWait(samples);
      console.log(JSON.stringify({
        enabled: cfg.devlab.enabled,
        candidateRepo: cfg.devlab.candidateRepo,
        runningJobs: cap.runningJobs,
        maxRunningJobs: cfg.devlab.maxRunningJobs,
        queuedJobs: cap.queuedJobs,
        maxQueuedJobs: cfg.devlab.maxQueuedJobs,
        queueStats: stats,
        runs: runs.map((r) => ({ batchId: r.batchId, prNumber: r.prNumber, runId: r.runId, priority: r.priority, status: r.status, jobCount: r.jobCount })),
      }, null, 2));
      return;
    }
    throw new Error("usage: loom-pi devlab status");
  }
  if (opts.cmd === "gpu") {
    const { assertGpuEnabled, loadConfig, gpuNames, boxDevices } = await import("../lib/config.ts");
    const G = await import("../lib/gpulock.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const names = gpuNames(cfg);
    const [sub, gpu, ...rest] = opts.rest;
    // GPU:DEV (dualrig:igpu) names one device of a box with boxes[].devices; its GPU is the part before the colon.
    const base = gpu ? G.parseLockName(gpu).gpu : gpu;
    const usage = `usage: loom-pi gpu status [GPU] | lock GPU --purpose TEXT [--priority ${G.PRIORITIES.join("|")}] [--timing] [--eta MIN] [--who NAME] [--pid PID] [--wait SECONDS] [--hold-min N] | acquire GPU --purpose TEXT [lock options] | unlock|release GPU ID | run GPU [lock options] -- CMD... | halt-clear BOX --reason TEXT`;
    if (sub === "status") {
      assertGpuEnabled(cfg, base);
      return void console.log(G.formatGpuLocks(cfg.stateDir, gpu ? [gpu] : names, Date.now(), (g) => boxDevices(cfg, g)).join("\n"));
    }
    if (sub === "usage") {
      // Per box from box-runs.jsonl (lib/boxruns.ts): busy %, wait and hold, empty-queue minutes; WS... adds other
      // workspaces sharing the boxes (their rows are their own).
      const B = await import("../lib/boxruns.ts");
      const o = options(opts.rest.slice(1), ["--hours"], []);
      const hours = Number(o["--hours"]?.[0] ?? 24);
      const dirs = [cfg.stateDir, ...o._.map((w) => loadConfig(path.resolve(cwd, w)).stateDir)];
      const rows = [...new Set(dirs)].flatMap((d) => B.readBoxRuns(d));
      const to = Date.now();
      return void console.log(B.formatBoxUsage(B.boxUsage(rows, to - hours * 3_600_000, to), hours).join("\n"));
    }
    if (sub === "halt-clear") {
      // A person's call (lib/boxrun.ts): show the halt, check the box's health, then move HALT aside with who and why.
      const { findBox } = await import("../lib/box.ts");
      const box = findBox(cfg, gpu ?? "");
      if (!box.safeRun) throw new Error(`box ${gpu} has no safeRun runner in loom-distro.json`);
      const o = options(rest, ["--reason"], []);
      const reason = o["--reason"]?.[0];
      if (!reason) throw new Error("usage: loom-pi gpu halt-clear BOX --reason TEXT (why it is safe to resume)");
      const L = box.safeRun.locks;
      const stamp = new Date().toISOString().replace(/[-:]/g, "").slice(0, 13);
      const tag = reason.replace(/[^\w.-]+/g, "-").slice(0, 40);
      const remote = [
        `[ -e ${L}/HALT ] || { echo "no HALT on ${gpu}"; exit 0; }`,
        `echo "== HALT"; cat ${L}/HALT`,
        `echo "== health"; (amd-smi list >/dev/null 2>&1 || /opt/rocm/bin/amd-smi list >/dev/null 2>&1) || { echo "amd-smi does not answer: not clearing"; exit 5; }`,
        `p=$( (amd-smi process 2>/dev/null || true) | grep -ciE "pid[^0-9]*[1-9]")`,
        `[ "\${p:-0}" -eq 0 ] || { echo "GPU processes still present: not clearing"; exit 6; }`,
        `printf "%s cleared by %s: %s\n" "$(date "+%F %T")" "$USER@local" ${"'" + reason.replace(/'/g, "'\\''") + "'"} >> ${L}/HALT`,
        `mv -f ${L}/HALT ${L}/HALT.cleared-${stamp}-${tag} && echo "cleared: ${L}/HALT.cleared-${stamp}-${tag}"`,
      ].join("; ");
      const r = spawnSync(box.sshBin, [...box.sshArgs, box.host, remote], { stdio: "inherit" });
      process.exitCode = r.status ?? 1;
      return;
    }
    if (!["lock", "acquire", "unlock", "release", "run"].includes(sub)) throw new Error(usage);
    const unlock = sub === "unlock" || sub === "release";
    if (!unlock) assertGpuEnabled(cfg, base);
    if (!names.includes(base)) throw new Error(`${gpu ? `unknown GPU ${gpu}` : "no GPU named"}: use one of ${names.join(", ")}\n${usage}`);
    if (unlock) {
      if (!rest[0]) throw new Error(usage);
      return void console.log(G.release(cfg.stateDir, gpu, rest[0]) ? `released ${rest[0]} on ${gpu}` : `${rest[0]} holds nothing on ${gpu}`);
    }
    // parseArgs puts everything after -- in piArgs: here it is the command to run.
    const o = options(rest, ["--purpose", "--priority", "--eta", "--who", "--pid", "--wait", "--hold-min"], ["--timing"]);
    const cmd = opts.piArgs ?? [];
    if (sub === "run" && !cmd.length) throw new Error(usage);
    const priority = o["--priority"]?.[0] ?? "other";
    if (!G.PRIORITIES.includes(priority)) throw new Error(`--priority is one of ${G.PRIORITIES.join(", ")}`);
    const purpose = o["--purpose"]?.[0] ?? (sub === "run" ? cmd.join(" ").slice(0, 120) : undefined);
    if (!purpose) throw new Error(`--purpose is required\n${usage}`);
    const req = { who: o["--who"]?.[0] ?? `${process.env.USER ?? "user"} cli`, purpose, priority, timing: !!o["--timing"], ...(o["--eta"] ? { etaMin: Number(o["--eta"][0]) } : {}),
      // lock: the lock lives as long as the calling shell (or --pid); run: as long as this process.
      pid: sub === "run" ? process.pid : Number(o["--pid"]?.[0] ?? process.ppid) };
    // acquire: wait for the turn (default without limit), then hold detached for --hold-min (default 240) minutes.
    const waitS = o["--wait"] ? Number(o["--wait"][0]) : sub === "lock" ? 0 : undefined;
    const holdMin = o["--hold-min"] ? Number(o["--hold-min"][0]) : sub === "acquire" ? 240 : undefined;
    if (holdMin !== undefined && !(holdMin > 0)) throw new Error("--hold-min is a number of minutes > 0");
    const onWait = (why, pos) => console.error(`waiting for ${gpu}: ${why}${pos > 0 ? ` (position ${pos + 1})` : ""}`);
    let held;
    try {
      held = await G.acquire(cfg.stateDir, gpu, req, { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, onWait, timeoutMs: waitS === undefined ? undefined : waitS * 1000, pollMs: 2000 });
    } catch (e) {
      console.error(e.message);
      process.exitCode = 2;
      return;
    }
    if (holdMin !== undefined && sub !== "run") {
      const until = G.detachHolder(cfg.stateDir, gpu, held.id, new Date(Date.now() + holdMin * 60_000).toISOString());
      return void console.log(`${held.id}\nholding ${gpu} until ${until.slice(11, 16)} UTC (release it when done: loom-pi gpu release ${gpu} ${held.id})`);
    }
    if (sub !== "run") return void console.log(held.id);
    const { spawn } = await import("node:child_process");
    const child = cmd.length === 1 ? spawn(cmd[0], { stdio: "inherit", shell: true }) : spawn(cmd[0], cmd.slice(1), { stdio: "inherit" });
    const stop = (sig) => child.kill(sig);
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
    const code = await new Promise((res) => {
      child.on("exit", (c, sig) => res(c ?? (sig ? 128 : 1)));
      child.on("error", (e) => (console.error(e.message), res(127)));
    });
    held.release();
    process.exitCode = code;
    return;
  }
  if (opts.cmd === "submit") {
    // loom_submit's runner from the shell (docs/submit.md): the recipes, what is in flight, the A/A calibration.
    const { loadConfig } = await import("../lib/config.ts");
    const S = await import("../lib/submitrun.ts");
    const o = options(opts.rest, ["--pairs", "--commit", "--by"], []);
    const [sub, recipe] = o._;
    const cfg = loadConfig(findWorkspace(cwd));
    if (sub === "list" || sub === "status" || !sub) return void console.log(await S.submitStatus(cfg, sub === "list" ? "list" : "status"));
    if (sub === "calibrate") {
      const { defaultRunner } = await import("../lib/exec.ts");
      const { Git } = await import("../lib/git.ts");
      const { Ledger } = await import("../lib/ledger.ts");
      const { loadTransports } = await import("../lib/transport.ts");
      await loadTransports();
      const r = await S.calibrateRecipe({ cfg, ledger: new Ledger(cfg.ledgerPath), git: new Git(defaultRunner, cfg.submit.repo, cfg.source), log: (s) => process.stdout.write(s) }, recipe ?? "default", o["--pairs"] ? Number(o["--pairs"][0]) : undefined);
      if (!r.ok) {
        console.error(`calibration failed: ${r.why}`);
        process.exitCode = 1;
        return;
      }
      return void console.log(r.text);
    }
    if (sub === "release") {
      // A release recipe for one commit, in the foreground (an overseer runs it as a job); publishing needs an approval.
      const { defaultRunner } = await import("../lib/exec.ts");
      const { Git } = await import("../lib/git.ts");
      const { loadTransports } = await import("../lib/transport.ts");
      const { runRelease } = await import("../lib/releaserecipe.ts");
      await loadTransports();
      const r = await runRelease({ cfg, git: new Git(defaultRunner, cfg.submit.repo, cfg.source), run: defaultRunner, log: (s) => process.stderr.write(s) }, { ...(recipe ? { recipe } : {}), ...(o["--commit"] ? { commit: o["--commit"][0] } : {}) });
      console.log(r.text);
      process.exitCode = r.status === "released" || r.status === "awaiting-approval" ? 0 : 1;
      return;
    }
    if (sub === "approve-release") {
      // The user's (or an overseer's) approval to publish one commit with one release recipe: a recorded decision.
      const { approveRelease } = await import("../lib/releaserecipe.ts");
      const commit = o._[2];
      if (!recipe || !commit) throw new Error("usage: loom-pi submit approve-release RECIPE COMMIT [--by NAME]");
      const id = approveRelease(cfg, recipe, commit, o["--by"] ? o["--by"][0] : "user");
      return void console.log(`recorded ${id}: publishing ${commit} with recipe ${recipe} is approved; run the release again (loom-pi submit release ${recipe} --commit ${commit})`);
    }
    throw new Error("usage: loom-pi submit status | list | calibrate [RECIPE] [--pairs N] | release [RECIPE] [--commit C] | approve-release RECIPE COMMIT [--by NAME]");
  }
  if (opts.cmd === "lint") {
    const { loadConfig } = await import("../lib/config.ts");
    const { lintPackage, newFindings } = await import("../lib/lint.ts");
    const { readState } = await import("../lib/state.ts");
    const o = options(opts.rest, ["--vs"], ["--all"]);
    if (o._.length !== 1) throw new Error("usage: loom-pi lint PKG [--vs PKG | --all]");
    const cfg = loadConfig(findWorkspace(cwd));
    const lo = { exactKernels: cfg.quality.exactKernels, twins: cfg.quality.twins };
    const pkg = path.resolve(cwd, o._[0]);
    const found = lintPackage(pkg, lo);
    if (!found) throw new Error(`${pkg} has no program/*.loom to lint`);
    const vsPkg = o["--all"] ? undefined : o["--vs"] ? path.resolve(cwd, o["--vs"][0]) : readState(cfg.stateDir).champion?.pkg;
    const base = vsPkg ? lintPackage(vsPkg, lo) : undefined;
    if (vsPkg && !base) throw new Error(`${vsPkg} has no program/*.loom to compare with`);
    const shown = base ? newFindings(found, base) : found;
    const count = (xs) => ["concurrent-alias", "afn-twin", "afn-exact"].map((r) => `${r} ${xs.filter((f) => f.rule === r).length}`).join(", ");
    console.log(`${pkg}: ${count(found)}${base ? `\nnew vs ${vsPkg} (${count(base)}): ${shown.length}` : ""}`);
    for (const f of shown) console.log(`  ${f.rule}: ${f.text}`);
    process.exitCode = base && shown.length ? 1 : 0;
    return;
  }
  if (opts.cmd === "bless") {
    const { loadConfig } = await import("../lib/config.ts");
    const { bless, verifyProtected } = await import("../lib/protect.ts");
    const { requestReload } = await import("../lib/supervise.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    const fp = bless(cfg.workspace, cfg.stateDir, cfg.protect);
    const v = verifyProtected(cfg.workspace, cfg.stateDir, cfg.protect);
    if (v.changed.length) throw new Error(`bless verification failed: ${v.changed.join(", ")}`);
    console.log(`blessed ${Object.keys(fp).length} protected file(s) (loom-distro.json=${(fp["loom-distro.json"] ?? "").slice(0, 12)})`);
    if (!opts.rest.includes("--no-reload")) {
      requestReload(cfg.stateDir, new Date(), { now: true });
      console.log("reload requested now (atomic bless+reload)");
    }
    return;
  }
  if (opts.cmd === "decide") {
    const { loadConfig } = await import("../lib/config.ts");
    const { recordDecision } = await import("../lib/orchestrator.ts");
    const text = opts.rest.join(" ").trim();
    if (!text) throw new Error("usage: loom-pi decide TEXT");
    const d = recordDecision(loadConfig(findWorkspace(cwd)), text);
    return void console.log(`recorded ${d.id}; the orchestrator wakes on it`);
  }
  if (opts.cmd === "orchestrate") {
    const { loadConfig } = await import("../lib/config.ts");
    const cfg = loadConfig(findWorkspace(cwd));
    if (!cfg.orchestrator.enabled) throw new Error("the orchestrator is off: set orchestrator.enabled in loom-distro.json");
    if (opts.rest.includes("--once")) {
      const { defaultRunner } = await import("../lib/exec.ts");
      const { dashboard } = await import("../lib/dashboard.ts");
      const { wakeOnce } = await import("../lib/orchestrator.ts");
      const r = await wakeOnce({ cfg, run: defaultRunner, status: () => dashboard(cfg) });
      return void console.log(`${r.why}${r.log ? `: ${r.log}` : ""}`);
    }
    const { JobStore } = await import("../lib/jobs.ts");
    const store = new JobStore(path.join(cfg.stateDir, "jobs"));
    if (store.status("supervise-orchestrator")?.state === "running") return void console.log("the orchestrator is already running");
    const m = store.start({ name: "supervise-orchestrator", cmd: `node --disable-warning=ExperimentalWarning "${path.join(ROOT, "scripts", "orchestrate.mjs")}" "${cfg.workspace}"`, cwd: cfg.workspace });
    return void console.log(`orchestrator started (pid ${m.pid}); log: ${path.join(cfg.stateDir, "orchestrator.log")}`);
  }
  if (opts.cmd === "approve" || opts.cmd === "decline") {
    const { loadConfig } = await import("../lib/config.ts");
    const { defaultRunner } = await import("../lib/exec.ts");
    const { Git } = await import("../lib/git.ts");
    const { Ledger } = await import("../lib/ledger.ts");
    const { decidePending } = await import("../lib/approval.ts");
    const o = options(opts.rest, ["--by"], []);
    const trial = o._[0];
    if (!/^t\d+$/.test(trial ?? "") || o._.length !== 1) throw new Error(`usage: loom-pi ${opts.cmd} TRIAL [--by NAME]`);
    const cfg = loadConfig(findWorkspace(cwd));
    return void console.log(await decidePending({ cfg, git: new Git(defaultRunner, cfg.workspace, cfg.source), ledger: new Ledger(cfg.ledgerPath) }, trial, opts.cmd, o["--by"]?.[0] ?? "user"));
  }
  if (opts.cmd === "numeric") {
    // The strict quality gate on one dev release, report only (quality.numericGate; scripts/numeric-gate.mjs).
    const { loadConfig } = await import("../lib/config.ts");
    const { JobStore } = await import("../lib/jobs.ts");
    const label = opts.rest.find((a) => /^t\d+$/.test(a));
    const cfg = loadConfig(findWorkspace(cwd));
    const store = new JobStore(path.join(cfg.stateDir, "jobs"));
    const name = `strict-gate${label ? `-${label}` : ""}`;
    if (opts.rest.includes("--status")) {
      const st = store.status(name);
      return void console.log(st ? `${name}: ${st.state}\n${store.tail(name, 3000)}` : `${name}: not started`);
    }
    if (!cfg.quality.numericGate?.enabled) throw new Error("quality.numericGate is off");
    if (store.status(name)?.state === "running") return void console.log(`${name} is already running`);
    const m = store.start({ name, cmd: `node --disable-warning=ExperimentalWarning "${path.join(ROOT, "scripts", "numeric-gate.mjs")}" "${cfg.workspace}"${label ? ` ${label}` : ""}`, cwd: cfg.workspace });
    return void console.log(`${name} started (pid ${m.pid}); loom-pi numeric${label ? ` ${label}` : ""} --status`);
  }
  if (opts.cmd === "unregister") {
    // A demoted champion's cleanChoices registration out of the knowledge base (lib/cleanchoices.ts unregisterChoices).
    const { loadConfig } = await import("../lib/config.ts");
    const { unregisterChoices } = await import("../lib/cleanchoices.ts");
    const trial = opts.rest[0];
    if (!/^t\d+$/.test(trial ?? "") || opts.rest.length !== 1) throw new Error("usage: loom-pi unregister TRIAL");
    const cfg = loadConfig(findWorkspace(cwd));
    const r = unregisterChoices(cfg, trial);
    return void console.log(r.changed.length || r.manual.length ? `${trial} in ${r.node}: ${[...r.changed, ...r.manual].join("; ")}` : `${trial}: nothing registered${r.node ? ` in ${r.node}` : ""}`);
  }
  if (opts.cmd === "reload") {
    const { dirtyRefusal } = await import("../lib/version.ts");
    const why = dirtyRefusal();
    if (why) throw new Error(`not reloading: ${why}`);
    const { loadConfig } = await import("../lib/config.ts");
    const { requestReload } = await import("../lib/supervise.ts");
    const now = opts.rest.includes("--now");
    requestReload(loadConfig(findWorkspace(cwd)).stateDir, new Date(), { now });
    return void console.log(now ? "reload requested now: at the end of the agent's current run (or now if it is idle); watch for the reloaded event" : "reload requested, batched: it happens when the prompt cache is cold anyway (the agent idle past the cache TTL, or right after a compaction), within 60 min at most; requests in between become one reload. --now skips the wait; watch for the reloaded event");
  }
  if (opts.cmd === "trace" || opts.cmd === "stats") {
    const lib = await loadLib();
    const cfg = lib.loadConfig(findWorkspace(cwd));
    if (opts.cmd === "trace") {
      const r = spawnSync("python3", ["-I", path.join(ROOT, "tools", "trace.py"), "--dir", cfg.traceDir, ...opts.rest], { stdio: "inherit" });
      process.exitCode = r.status ?? 1;
    } else {
      const session = opts.rest[0] ?? latestSession(cwd);
      if (!session) throw new Error("no session file found; pass one");
      const r = spawnSync("python3", ["-I", path.join(ROOT, "tools", "session-stats.py"), session], { stdio: "inherit" });
      process.exitCode = r.status ?? 1;
    }
    return;
  }
  const p = plan(opts, process.env, cwd);
  for (const n of p.notes) console.error(`loom-pi: ${n}`);
  if (opts.dryRun) {
    console.log([`cd ${p.cwd}`, ...Object.entries(p.env).map(([k, v]) => `${k}=${v}`), p.cmd, ...p.args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a))].join("\n"));
    return;
  }
  if (p.isolatedDir) {
    fs.mkdirSync(p.isolatedDir, { recursive: true });
    const sf = path.join(p.isolatedDir, "settings.json");
    const cur = fs.existsSync(sf) ? JSON.parse(fs.readFileSync(sf, "utf-8")) : {};
    fs.writeFileSync(sf, JSON.stringify(isolatedSettings(cur), null, 2));
    const mf = path.join(p.isolatedDir, "models.json");
    const src = path.join(os.homedir(), ".pi", "agent", "models.json");
    if (opts.copyModels && !fs.existsSync(mf) && fs.existsSync(src)) fs.copyFileSync(src, mf);
  }
  applyState(await loadLib(), p.cwd, p.state);
  recordLaunch(await loadLib(), p.cwd, argv, opts);
  if (p.env.TMPDIR) fs.mkdirSync(p.env.TMPDIR, { recursive: true });
  const agentDir = p.env.PI_CODING_AGENT_DIR ?? process.env.PI_CODING_AGENT_DIR ?? path.join(os.homedir(), ".pi", "agent");
  await ensureCompactionOwner(p.cwd, agentDir);
  const laneLoaded = (await loadLib()).loadConfig(p.cwd);
  ensureLaneIsolation(p.cwd, agentDir, laneLoaded.lane, { stateDir: laneLoaded.stateDir });
  const child = spawn(p.cmd, p.args, { cwd: p.cwd, env: { ...process.env, ...p.env }, stdio: "inherit" });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "box-setup") {
  // loom-pi box-setup BOX...: this workspace's subtree on the boxes (lib/boxsetup.ts).
  const { loadConfig } = await import("../lib/config.ts");
  const { boxSetup } = await import("../lib/boxsetup.ts");
  const { defaultRunner } = await import("../lib/exec.ts");
  const cfg = loadConfig(findWorkspace(process.cwd()));
  let ok = true;
  for (const b of process.argv.slice(3).length ? process.argv.slice(3) : cfg.boxes.filter((x) => x.enabled).map((x) => x.name)) {
    const r = await boxSetup(cfg, b, defaultRunner);
    console.log(`${b}: ${r.ok ? "ready" : "NOT READY"}\n  ${r.lines.join("\n  ")}`);
    ok &&= r.ok;
  }
  process.exit(ok ? 0 : 1);
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "watchdog") {
  // loom-pi watchdog ...: the fleet watchdog (scripts/watchdog.mjs), its arguments passed as they are.
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(path.dirname(fileURLToPath(import.meta.url)), "watchdog.mjs"), ...process.argv.slice(3)], { stdio: "inherit" });
  process.exit(r.status ?? 1);
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === "mail") {
  // loom-pi mail ...: mail between agents (scripts/mail.mjs), its arguments passed as they are.
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(path.dirname(fileURLToPath(import.meta.url)), "mail.mjs"), ...process.argv.slice(3)], { stdio: "inherit" });
  process.exit(r.status ?? 1);
} else if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((e) => {
    console.error(`loom-pi: ${e.message}`);
    process.exit(2);
  });
}
