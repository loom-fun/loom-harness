/**
 * Workspace configuration, so no path or port is ever typed into a command.
 *
 * Read from `<cwd>/loom-distro.json`, then `<agentDir>/loom-distro.json`.
 * Everything has a default that matches the layout of the Inkling-2 work tree
 * (`work/<model>/` beside `.agents/skills/`), and `~` expands.
 */

import type { SpillCfg } from "./spill.ts";
import type { NumericGateConfig } from "./numericgate.ts";
import type { FillCfg } from "./boxfill.ts";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerLockRoot } from "./lockroot.ts";
import { type GpuRefusal, registerGpuRefusals } from "./gpulock.ts";
import { fileURLToPath } from "node:url";
import { DEFAULT_EXACT_KERNELS } from "./lint.ts";
import { type LaneCfg, laneCfg } from "./laneisolation.ts";
import { DEFAULT_DISMISS_RULES, type DismissCfg } from "./dialogs.ts";
import { type AdmissionCfg, DEFAULT_ADMISSION } from "./admission.ts";

/**
 * The event types that wake `digest --wait` (supervise.digest.wakeEvents): a question, a stall, a verdict (kept,
 * fast-track, a trial not kept, an async result), something that must not happen, a release ready or failing. Not
 * compactions, launches, rankings, scouts or other routine progress: on any change the watcher woke the overseer 3
 * times in its first minute at ~800k context (2026-12-11), and the overseer put `sleep 900` in front of it.
 */
export const DEFAULT_DIGEST_WAKE_EVENTS = ["question", "stalled", "kept", "fast-track", "result", "async-result", "ready-for-release", "incident", "champion-failed", "release-failed", "promote-main-failed", "unpublishable"];

/**
 * Programs that run their work on another machine (ssh, scp, the lab wrapper): no local load, so they are not held
 * during a timed stage (rig-2 debugging was blocked through a 34-minute guard stage).
 */
export const REMOTE_PROGRAMS = ["ssh", "scp", "sftp"];

/** The configured boxes' names: a wrapper program named after its box (`tools/BOX run ...`) runs its work there. */
export const boxWrappers = (raw: any): string[] => (Array.isArray(raw?.boxes) ? raw.boxes.map((b: any) => b?.name).filter((n: any) => typeof n === "string" && n) : []);

export interface CommandTemplates {
  /** Build a package for a label. Placeholders: {label} {pkg} {workspace} {python} {venv} {skills}. */
  build?: string;
  /** Fast benchmark of a built package; its last JSON line is the metrics. */
  perf?: string;
  /**
   * Benchmarks for a trial's focus (loom_try focus: decode, prefill, all), used instead of perf for the paired rounds,
   * so a trial measures what its lever targets and a rejected one stays cheap. Guards still run for every candidate
   * that could be kept.
   */
  perfFocus?: Record<string, string>;
  /** Quick correctness gate; its last JSON line carries a `verdict`. */
  gate?: string;
  /**
   * Serving scenarios a single-request gate misses (staggered mixed-length concurrency with drafting,
   * cancellation), run like the gate for a candidate that could be kept; e.g. scripts/loom/scenarios.py {pkg}.
   */
  scenarios?: string;
  /** Unit tests of kernels; exit code decides. */
  unit?: string;
  /**
   * Serve-path compile check (CPU-only, runs after kernels and before taking the GPU lock): validates the package
   * with loom-serve's own compile flags / occupancy budget (catches VGPR/registration failures before perf).
   */
  serveCheck?: string;
  /** Milestone-only agentic long-context benchmark (L2, e.g. scripts/agent_longctx_bench.py --mode short/full; never per-trial). */
  milestoneAgentBench?: string;
  /**
   * Promotion-batch determinism suite command (lib/determinism.ts, Prevention Part 2): receives {arm}
   * (serial-diff | dirty-server | prefix-cache-off | repeat-run), {pkg}, {serialPkg}, {src}, {label}.
   * Last JSON line carries `verdict` ("PASS" | "FAIL" | "CANNOT").
   */
  determinism?: string;
  /**
   * Run on each box before its runner takes a trial (lib/boxpreflight.ts): {src} the champion's source, {pkg} its package,
   * {out} a scratch directory there. A failure raises an "infra" event and that box takes no trial.
   */
  boxPreflight?: string;
  /**
   * Static lint of a built package, instead of the built-in Loom IR lint (lib/lint.ts), when quality.lint is on:
   * {pkg} and {champion} (the champion's package); a non-zero exit rejects the trial with its output.
   */
  lint?: string;
  /** Compile one root kernel and write a compile report: {kernel} {report}. */
  compile?: string;
  /** Print loom-serve HAL dispatch statistics for {pkg} (per-kernel feedback on each trial). */
  profile?: string;
  /** Final stages, run once on the champion by loom_finish, in order (e.g. full gates, audit, report, publish check). */
  finish?: Record<string, string>;
  /**
   * Publishing, run only by the user with `loom-pi release dev|main` after loom_finish passed on the current champion
   * (main also needs --approved). Placeholders as for build, plus {champion}.
   */
  release?: { dev?: string; main?: string };
}

export interface GuardRegime {
  name: string;
  /** Command template, like commands.perf; {pkg} is the package to measure. */
  command: string;
  /** Allowed regression, percent, in the metric's better direction. */
  marginPct: number;
  /** Pairs at the first look, then doubled once if the result is uncertain. */
  pairs: number;
  /** Metrics to guard; default all numeric metrics the command prints. */
  metrics?: string[];
  /** The profile scenario of this guard's workload (dec, pf8k, long32k, long64k, c4, dec-d0); inferred for perf_decode.py. */
  profileScenario?: string;
  /**
   * Maximum token/context position exercised by this guard (e.g. 4096 or 8192 for short-context guards).
   * When an exact trial declares `minContextPos > maxContextPos` (context-gated pos>=N change), this guard is
   * skipped rather than re-timed and short parity is covered by the exactness gate (Fix 3).
   */
  maxContextPos?: number;
  /**
   * When it runs: always (default); "nonExact": for a trial not declared exact; "acceptance": the held-out rung
   * (perf_decode.py --heldout), for a trial whose measured *_acc moved beyond its floor (resolved, or its estimate past
   * the floor) or whose change touches the drafter or sampler (acceptancePaths, acceptanceKnobs).
   */
  when?: "nonExact" | "acceptance";
  /** Globs of source paths that make an "acceptance" guard run, e.g. ["kit/draft/**"]. */
  acceptancePaths?: string[];
  /** A regular expression on env knob names whose change makes an "acceptance" guard run, e.g. "^(DSPARK_|SAMPLER_)". */
  acceptanceKnobs?: string;
  /** Its result says only pass or fail per metric, no numbers (the held-out prompts stay unseen by the agent). */
  blind?: boolean;
  /** Point estimates each listed metric must reach (percent, better direction), e.g. {"ho_tps": 0}: a gain must generalize. */
  atLeastPct?: Record<string, number>;
  /** Override `atLeastPct` for `fix: true` trials (`false` or omitted: drop `atLeastPct` on fix trials and use normal `marginPct`). */
  atLeastPctOnFix?: Record<string, number> | false;
}

export interface DevlabConfig {
  enabled: boolean;
  /** Public personal HF candidate repo (programs-only, never real repo dev/main). */
  candidateRepo: string;
  /** Published HF baseline repo for paired same-runner ABBA `fun` side. */
  baselineRepo: string;
  /** Baseline revision (SHA or branch) for `fun` side. */
  baselineRevision: string;
  /** Local clone of loom-skills with SSH remote (git@github.com:loom-fun/loom-skills.git). */
  skillsRepoPath: string;
  /** GitHub OWNER/REPO of loom-skills (default: loom-fun/loom-skills). */
  skillsGithubRepo: string;
  /** PR label that triggers DevLab Dispatch (default: devlab-debug). */
  prLabel: string;
  /** Branch prefix for harness-owned PRs (ownership guard for mandatory auto-cleanup). */
  branchPrefix: string;
  /** The box a fallback runs on when the pool is slow or down (a boxes[].name; "": no box fallback). */
  fallbackBox: string;
  /** Hard cap on concurrently RUNNING DevLab jobs (default calibrated to observed ~8-9 concurrent Linux Strix runners). */
  maxRunningJobs: number;
  /** Polite cap on concurrently QUEUED DevLab jobs (default overnight 12 -> ~8 running + ready queue depth without self-queueing). */
  maxQueuedJobs: number;
  /** Observed concurrent Linux Strix device ceiling (running cap never exceeds observedPoolConcurrency - 1; default 9 -> 8). */
  poolSize: number;
  /** Windowed PT caps calibrated to real observed pool concurrency: overnight (18:00-07:00), morning (07:00-12:00), rush (12:00-18:00). */
  overnightCaps: { maxRunningJobs: number; maxQueuedJobs: number };
  morningCaps: { maxRunningJobs: number; maxQueuedJobs: number };
  rushCaps: { maxRunningJobs: number; maxQueuedJobs: number };
  /** Legacy alias kept in sync with maxRunningJobs. */
  maxConcurrentJobs: number;
  /** Max matrix jobs per experiment PR (<=3 polite shared-pool rule). */
  maxJobsPerPr: number;
  /** Pick-up deadline (minutes from dispatch until starting fallback & racing; null = no deadline). */
  pickupDeadlineMin: { critical: number | null; perf: number | null; exploratory: number | null };
  /** Dead-pool alert threshold: queued > poolDownMin while 0 repo strix jobs are in_progress (default: 30 min). */
  poolDownMin: number;
  /** Race critical-path gating checks on DevLab AND local/rig3 (whichever finishes first cancels the other). */
  raceCriticalPath: boolean;
  /** Dispatch DevLab jobs early as soon as their input artifact exists. */
  dispatchEarly: boolean;
  /** Explicit hrx-loom SDK pin for both fun & staging sides (prevents stale llm_config.json skew). */
  sdk: string;
  /** llama.cpp ROCm build pin for gates:full & A/B reference. */
  llamacpp: string;
  /** Explicit llama.cpp speculative-decoding args for carried models (pilot §5.6). */
  llamaSpec: string;
  /** Two-stage funnel ("two-stage": ABBA screen then full gates on winners; "single": both per candidate). */
  funnel: "single" | "two-stage";
  /** Stages eligible to offload to DevLab. */
  routes: ("trial-ab" | "gates" | "determinism" | "multisession")[];
  /** Mandatory automatic cleanup: close our own PR + delete loom-skills branch + delete non-champion HF branch. */
  autoCleanup: boolean;
  /** Number of champion HF candidate branches to retain before pruning superseded champions. */
  keepChampionBranches: number;
  /**
   * The workspaces sharing one DevLab queue and window, by lane name (lib/devlabqueue.ts, lib/devlabcampaign.ts,
   * lib/devlabingest.ts). None: the shared queue refuses every submission.
   */
  lanes: Record<string, DevlabLaneCfg>;
  /**
   * DevLab's runner devices by name, the first the default: aliases accepted on submit and the runner labels a job of
   * that device asks for. None: submissions carry no device.
   */
  devices: Record<string, { aliases: string[]; runnerLabels: string[] }>;
}

/** One lane of the shared DevLab queue (devlab.lanes.NAME). Every field has a neutral default. */
export interface DevlabLaneCfg {
  /**
   * How the refill planner treats it: "primary" (its P0 ahead of shared lanes' P0; a fair share against shared lanes),
   * "shared" (a reserved floor of the window, a fair share, held back while it dominates), "priority" (every job ahead
   * of the rest). Default "primary". A run or item naming no lane counts as the first primary lane.
   */
  role: "primary" | "shared" | "priority";
  /** The lane's own state directory (its .loom-distro) its DevLab results go to; "": the ingesting workspace's. */
  stateDir: string;
  /** Markdown that gets a line per finished job, instead of the trade-rebuild and confirm queues; "": none. */
  handoff: string;
  /** Parent model card (owner/repo) of its jobs; "": the candidate card's own repo. */
  modelCard: string;
  /** Pin the model card to the base (else candidate) card's @sha: a dev-only repo has no main branch to fetch. */
  pinModelCard: boolean;
  /** Job classes it may submit (P0, CAL, P1, P2, P3); empty: all. */
  classes: string[];
  /** Record the device on every entry and batch, the default device too. */
  tagDevice: boolean;
  /** Paired A/B (abba) submissions need the 4-rung evidence ladder (labels with an aa- calibration tag excepted). */
  evidenceLadder: boolean;
  /** Closed families refused at submit: a label regex (case-insensitive) and why. */
  closedDoors: { pattern: string; reason: string }[];
  /** Caps on its pending P1/P2 entries, kbench and the rest counted apart (0: no cap). */
  maxPending: number;
  maxKbenchPending: number;
  /** Label substrings ranking its non-P0 jobs within a class (higher first); only for shared and priority lanes. */
  labelRank: Record<string, number>;
  /** Absolute floors (tok/s) per decode metric below which a session marks its runner degraded; {}: the defaults. */
  decodeFloors: Record<string, number>;
  /** Where kbench ladder manifests are written ("": not written). */
  kbenchDir: string;
  /** Label regex of kbench ladder passers queued straight for confirmation ("": none). */
  kbenchConfirm: string;
}

/** One release lane (releaseLanes.NAME, lib/releaselane.ts). */
export interface ReleaseLaneCfg {
  /** The lane's workspace. */
  workspace: string;
  /** llama.cpp build its checks use. */
  llamaRef: string;
  /** Its dev-check steps, in order. */
  gateSteps: string[];
  /** Where its alerts go: file (appended to); none: the supervisor's pane. */
  alert: { file?: string };
  /** Longest GPU session one of its steps may hold, minutes. */
  maxSessionMin: number;
  /** Card sessions its CARD stage runs. */
  cardSessionsRequired: number;
}

/**
 * A machine driven by an external CLI (cli.machines, lib/transport-cli.ts). Every command is an argv template; `{name}`
 * is the job's name, `{box}` the machine, `{timeoutS}` one wait's seconds, `{path}`/`{dest}` a file to fetch and where
 * to, and `vars` fill the rest (e.g. `{run}`, a lab run id). The step's command goes to `start` on stdin.
 */
export interface CliMachine {
  start: string[];
  /** Waits for the job: exits with its exit code, or `waitTimeoutRc` while it still runs. */
  wait: string[];
  /** On wait's output: group 1 is the job's exit code, which tells the job's own exit from the CLI's failure. */
  exitPattern?: string;
  waitTimeoutRc?: number;
  fetch?: string[];
  kill?: string[];
  /** The job's full log, fetched after the job (a path `fetch` takes), so contract lines beyond wait's tail survive. */
  log?: string;
  /** On the CLI's output: the machine could not be reached (ssh drop) -> 255, retried. Default: common ssh errors. */
  unreachablePattern?: string;
  /** On wait's output: the job vanished without an exit code (reboot) -> 255. */
  lostPattern?: string;
  vars?: Record<string, string>;
}

export interface BoxConfig {
  name: string;
  /** ssh destination, e.g. user@192.0.2.10. */
  host: string;
  /** ssh options before the destination, e.g. ["-J", "me@bastion"]. */
  sshArgs: string[];
  /** The ssh program (tests use a local stand-in). */
  sshBin: string;
  /** Local path prefix -> the box's (longest first): the workspace, the harness, the weights, the package store. */
  pathMap: Record<string, string>;
  /** Template variables that differ on the box ({python}, {venv}, {skills}); applied before the path map. */
  vars: Record<string, string>;
  /** Shell lines run before every remote command (e.g. putting the box's venv on PATH). */
  env?: string;
  /** Command keys that run on the box: commands.perf, commands.perfFocus, commands.gate, ...; "guards" for measure.guards. */
  remote: string[];
  /** Target OS platform for this box (AMD GEAK v4 §1.2; default "linux"). Prevents Win-vs-Linux scheduling cross-contamination. */
  platform?: "linux" | "windows";
  /** Enforce a box-local exclusive GPU flock inside box-exec.mjs (default false; enable only once all box jobs share it). */
  gpuFlock?: boolean | string;
  /**
   * The box's own GPU runner (lib/boxrun.ts): job_start box: NAME then runs through it instead of the harness's box
   * runner. bg starts a detached run (`bg TAG [-d DEV] [-t S] [-m MEM] -- CMD`, prints "PID LOG"), wait waits for one
   * (`wait TAG MAX_S`: its exit code is the run's, 124 while still running, 99 on a halt), locks is the directory with
   * HALT and DENY. denyOnFault adds a run's script to DENY when that run halted the box.
   */
  /**
   * dryRunEnv: the box's scripts honor it (e.g. DRY_RUN=1: static checks, then exit), so job_start dryRun runs the
   * command with it first, without the queue and with the GPUs hidden from ROCm, and stops there if it fails.
   */
  safeRun?: { bg: string; wait: string; locks: string; denyOnFault?: boolean; dryRunEnv?: string };
  /**
   * The box's GPUs as its runner names them (safe-run -d), e.g. ["igpu", "r9700"]: then each has its own lock (GPU:DEV
   * in lib/gpulock.ts) and box-run takes only the device(s) a job asks for ("both", "all" or none: every one). Absent:
   * one lock for the whole box, as before.
   */
  devices?: string[];
  enabled: boolean;
}

/**
 * autoRelease.main.standIn (user decision 2026-11-28, qwen36): while Hugging Face main is still the commit `mainSha` (a
 * package no available SDK can serve), perf_vs_main measures against the package at `pkg` (workspace-relative or absolute)
 * instead of fetching main; the evidence and the main commit message name it (`label`). Once main moves (the first
 * promotion) it no longer applies. Off when absent.
 */
export interface MainStandIn {
  mainSha: string;
  pkg: string;
  label: string;
}

export interface ApprovedTrade {
  name: string;
  env: string;
  gains: Record<string, number>;
  losses: Record<string, number>;
}

export interface LoomConfig {
  workspace: string;
  model: string;
  /** Files that judge a change (golden references, gate and audit scripts); globs relative to the workspace. loom-distro.json is always included. */
  protect: string[];
  /** Absolute paths the agent may not read (lib/protect.ts hiddenHit): the held-out prompts. */
  hidden: string[];
  /** Generated files inside the source scope (build output, caches) to leave out of hashes and snapshots, gitignore syntax. */
  sourceIgnore: string[];
  /** Turn parts of the harness off, e.g. to measure what they are worth: {"compaction": false}. All default to on. */
  features: Record<string, boolean>;
  /** The code being optimized, relative to the workspace (e.g. ["kit"]). Git snapshots, hashes and reverts touch only these. */
  source: string[];
  venv: string;
  python: string;
  skillsDir: string;
  /** Sibling workspace directories for first-class transfer & closed-door sharing (lib/siblings.ts, Item 5). */
  siblings?: string[];
  /** Everything the harness owns: ledger, trace, jobs, packages. Excluded from git and from source hashes. */
  stateDir: string;
  /** Locks shared with other workspaces (GPU, boxes, CPU, measuring): root directory (default: stateDir). */
  locks: { root: string };
  /** This workspace's weight in the shared GPU queues (lib/gpulock.ts): >1 favours it among equal priorities. */
  gpuShare: number;
  ledgerPath: string;
  traceDir: string;
  port: number;
  commands: CommandTemplates;
  budgets: { vgpr: number; ldsBytes: number; minOccupancyPct: number };
  /** Differences below this many percent are reported as noise, whatever the spread says. */
  noiseFloorPct: number;
  thermal: { maxStartC: number; timeoutS: number };
  gpu: {
    /** gpu_busy_percent at or above this counts as in use by someone else. */
    busyPercent: number;
    /** Before a trial, a busy GPU with nobody else's process on it is re-sampled this long before refusing. */
    busyWaitS: number;
    /** A queued trial waits this long for the GPU (someone else's run, a busy device) before giving up. */
    queueWaitMin: number;
    sysfsBusy: string;
    /** Marker files whose presence means qualify/finalize owns the GPU. */
    markers: string[];
    /** When the agent itself runs on the GPU, its server port; benches wait for it to be idle. */
    agentPort?: number;
    /**
     * Stop, by pid, a loom-serve a dead self-consistency gate left behind (lib/gpu.ts gateOrphans: deployment file in a
     * gate_sc_* dir, reparented, cwd this workspace) before preflight reports it as "not ours". Off by default.
     */
    reapGateOrphans?: boolean;
  };
  memory: { gttBytes?: number; headroomGiB: number; /** What the model under test needs when it cannot be read from its package. */ testNeedGiB?: number; waitTimeoutS: number };
  /** Where the agent model runs. A local agent shares this machine's GPU memory with the model under test. */
  /** name: what the agent is called in its prompt (default Neon; two workspaces' agents can differ). */
  agent: { location: "remote" | "local"; name?: string; port?: number; statusUrl?: string; startCmd?: string; stopCmd?: string; warm: boolean; startTimeoutS: number };
  /** Per-kernel feedback: tokens decoded in one profile run, and the roofline file (bandwidth floor). */
  profile: {
    /** The machine's measured read-bandwidth ceiling, GB/s (a pure-read microbenchmark): loom_microbench reports % of it. */
    ceilingGBps?: number;
    /** keep: profile a trial that could be kept, or one whose mechanism check or request needs it; always: every measured trial. */
    when: "keep" | "always";
    tokens?: number;
    roofline?: string;
    top: number;
    /** A kernel whose time moves this many percent against the champion, and by this share of the step, is a side effect if outside the declared kernels or opposite to others. */
    shiftPct: number;
    shiftStepPct: number;
    /** Profile runs per package and scenario (merged; their spread sets how far a kernel must move to count). */
    reps: number;
    /** Which scenario profile_hal.py runs for a trial's focus ({scenario} in commands.profile); key "default" otherwise. */
    scenarios: Record<string, string>;
    /** Kernel families, [[name, regex], ...] or a JSON file of them (loom-benchmark's profile_families.json format). */
    families?: string | Array<[string, string]>;
    /** For decode: the roofline weight kinds (bytes_by_kind) each family reads, for its achieved bandwidth. */
    familyKinds?: Record<string, string[]>;
    /**
     * Timeline mode for loom_profile (off when unset): the HAL timeline of the measured requests instead of statistics,
     * read with the workspace's irpf_trace.py (`reader`), with clocks and throttling from its gpu_metrics.py (`metrics`).
     * Paths may use {workspace}.
     */
    timeline?: { reader: string; metrics?: string; /** kernel_roofline.py, for the microbenchmarks below ({workspace} allowed). */ roofline?: string };
    /** Static-shape microbenchmarks for roofline verdicts on hot kernels: kernel or family name -> .loom file (lib/roofline.ts). */
    microbench?: Record<string, string>;
  };
  /** How a trial is measured against the champion. */
  measure: {
    /**
     * Group-sequential looks, in cumulative pairs (each pair = one champion run and one trial run, ABBA order).
     * The trial stops at the first look that decides; earlier looks use a stricter interval (99%) so stopping
     * early does not inflate false wins. A benchmark run can take minutes, so clear results should stop at 3.
     */
    looks: number[];
    /** Drop a round whose two arms started this many degrees apart. */
    armDiffC: number;
    /**
     * A round whose trial/champion ratio is this many percent away from the median ratio of the other rounds is
     * measured again once (a transient slow run in one arm, seen on the lab machine at -4.8%). At most
     * `maxRemeasure` rounds per trial; the replaced rounds are kept in the trace and reported.
     */
    outlierPct: number;
    maxRemeasure: number;
    /**
     * When the last look is undecided but promising (the estimate favours the candidate, its worst case within one
     * floor of zero), measure up to this many pairs and decide once more (0: off). For small wins that 10 pairs cannot
     * resolve; the smallest effect ever kept is still noiseFloorPct.
     */
    /**
     * Decide an exact, kernel-local trial on the changed kernels' device time, with end-to-end tok/s as a
     * non-inferiority guard of e2ePairs pairs (lib/kernelproxy.ts). Precondition before enabling: an A/A of the proxy on
     * THIS machine (try.mjs WORKSPACE --calibrate --proxy k1,k2) at an idle point; another box's A/A only validates the
     * method (its memory split differs). Without a calibration a trial is measured end to end as usual.
     */
    kernelProxy: { enabled: boolean; e2ePairs: number };
    /** An uncertain guard doubles its pairs up to this many before it is settled (lib/guards.ts settleUncertain). */
    guardMaxPairs: number;
    /**
     * A guard still uncertain at guardMaxPairs with an estimate worse than half its margin is measured up to this many
     * pairs before it is settled (0: off). Guards near zero or positive still stop at guardMaxPairs.
     */
    guardExtendPairs: number;
    extendTo: number;
    /**
     * The most pairs the perf stage measures (default 10): looks past it are dropped and extendTo is capped at it. An
     * exact change still undecided there with a positive estimate is parked on the stack (lib/stack.ts).
     */
    perfMaxPairs: number;
    /**
     * Warm A/B (lib/warm.ts): keep both arms' servers up for the perf stage instead of starting one per run. The perf
     * command must accept --serve and LOOM_PERF_URL (scripts/loom/perf_decode.py does). Off by default; run an A/A
     * with it on before trusting the floor.
     */
    warm: boolean;
    /** Scoped warm A/B for specific focuses only (e.g. ["long32k"]); never applies to perf_longproxy.py or short/c4 focuses. */
    warmFocus?: string[];
    /** Scoped warm A/B for specific guard names only (e.g. ["long"] for pure 32k/64k); short/c4/heldout/d0 guards stay cold. */
    warmGuards?: string[];
    /** Metrics that decide better or inconclusive; any metric that is clearly worse still rejects. Empty: all. */
    primary: string[];
    /**
     * A focus's own primary metrics (a key of commands.perfFocus -> metrics), e.g. {long: ["dec32k_tps", "dec64k_tps"]}:
     * a trial with that focus is decided on them, and the default primary metrics it does not name are checked as a
     * non-inferiority guard on commands.perf (guard "primary"), so a long-context win cannot hide a short regression.
     */
    focusPrimary: Record<string, string[]>;
    /**
     * "nonExact": a trial not declared exact runs pair i at seed seedBase+i (both arms, so pairs stay paired; env
     * LOOM_PERF_SEED, honoured by scripts/loom/perf_decode.py), so its CI covers seed variance, not only timing noise
     * (AUDIT P9). An A/A calibration then varies seeds too. "off": every run at the command's own seed.
     */
    varySeed: "off" | "nonExact";
    seedBase: number;
    /**
     * A focus trial (measure.focusPrimary) wins when any focus primary resolved better and none resolved worse: an
     * unresolved other focus primary is not a loss (the guards still run). Off: every primary must resolve.
     */
    focusAnyWin: boolean;
    /** Set by focusMeasureCfg for a focus trial when focusAnyWin is on; read by decide(). Not a config key. */
    anyPrimaryWins?: boolean;
    /** Metrics reported but never used to decide. */
    ignore: string[];
    /** A win larger than this (percent), or twice the largest kept gain, is re-measured before it is kept. */
    confirm: { ceilingPct: number; rounds: number; agreePct: number; absTolPp?: number };
    /**
     * Verify once per promotion batch instead of per keep (lib/promotion.ts, Item 1, default off):
     * per trial run only cheap tripwire guards; defer heavy guards, gate and scenarios until `batchKeeps`
     * provisional keeps or `maxHours`, bisecting on failure. Releases refuse provisional champions.
     */
    verifyOnPromotion?: { enabled: boolean; batchKeeps: number; maxHours: number; tripwireGuards: string[] };
    /**
     * Trade-offs (user decision 2026-11-26): a resolved primary win is better despite resolved losses when every loss
     * is under maxLossPct and the best gain is at least ratio x the worst loss. Unset: any resolved loss rejects. The
     * gate, every guard, the held-out rung and the tripwire still apply; the verdict and the release notes name the trade.
     */
    tradeoff?: { ratio: number; maxLossPct: number };
    /**
     * Trades the user approved (2026-11-28, qwen36 q11: SPEC_CTX_MAX buys dec32k with a little long prefill), not a
     * general relaxation: a trial whose env sets a knob matching `env` (a regex over the knobs it sets differently from
     * the champion) is better when every `gains` metric resolved better by at least its percent and every resolved loss
     * on a `losses` metric is at most its percent (magnitude). Any other resolved loss is judged by measure.tradeoff as
     * usual (none allowed without it); the guards keep their margins except for the `losses` metrics, which get the
     * larger of the guard's margin and the trade's bound. The verdict names the approved trade.
     */
    approvedTrades?: ApprovedTrade[];
    /** Set by approvedTradeCfg for a trial that matches one; read by decide() and the guards. Not a config key. */
    approvedTrade?: ApprovedTrade;
    /** Every N kept changes, measure the champion against the frozen baseline and compare with claimed gains. */
    audit: { everyKeeps: number; rounds: number };
    /**
     * Guard regimes: before a win is kept, each guard's command (same contract as commands.perf: last JSON line of
     * metrics) is measured champion-vs-candidate, and the change is kept only if every guard metric is shown NOT
     * WORSE by more than marginPct (non-inferiority). Long context, long prefill and concurrency live here, so a
     * change that speeds up short decode cannot silently slow them down.
     */
    guards: GuardRegime[];
  };
  /**
   * Whether loom_try returns at once and runs the trial in the background (the agent keeps working and gets the
   * result as a message). auto: background for a remote agent, wait for a local one (its own generation uses the
   * GPU, and local models do better with less to juggle). Background needs {src} in commands.build.
   */
  /**
   * Second measurement machines (lib/box.ts). Each runs its own trial runner that takes trials from the same queue:
   * packages are built here and shipped without weights, the GPU stages run there over ssh, and a trial is compared
   * with the champion on the same box (its own noise floor), so numbers from different boxes are never mixed.
   */
  boxes: BoxConfig[];
  /** Optional AMD DevLab Dispatch backend (lib/devlab.ts) for massively parallel paired A/B & timing-free gates. */
  devlab: DevlabConfig;
  /** Release lanes by name (lib/releaselane.ts, scripts/release-lane.mjs); none: enqueue refuses. */
  releaseLanes: Record<string, ReleaseLaneCfg>;
  trial: {
    async: "auto" | "always" | "never";
    maxInFlight: number;
    /** Refuse a local trial whose loom-compile/loom-serve are not the configured venv's hrx-loom (lib/sdkcheck.ts). */
    sdkPreflight: boolean;
    /** How a background trial's result reaches the agent: steer (after its current tool calls) or followUp (when its run ends). */
    deliverAs: "steer" | "followUp";
    /**
     * Minutes an idle trial runner waits for work before it exits (0: exit on an empty queue). While several wait, the
     * one idle longest takes the next trial (lib/runnerfair.ts), so a box with a slow preflight still gets trials.
     */
    runnerLingerMin: number;
    /**
     * A trial measured better than its champion but superseded (another keep landed meanwhile) is rebased onto the new
     * champion and queued at the front, at most `max` times per change (lib/supersede.ts). Off by default.
     */
    supersededRequeue?: { enabled: boolean; max?: number };
    /**
     * A box trial whose ssh connection dropped (lib/boxretry.ts) is unmeasured, re-queued at the front at most `max`
     * times per change (default 2), and the box's runner takes nothing until the box answers ssh (or waitMin passes,
     * then an infra event; default 10). Off by default.
     */
    boxRetry?: { enabled: boolean; max?: number; waitMin?: number };
    /**
     * Box preflight: a process matching this regex (a model server) on the box while its GPU lock has no holder is
     * foreign (an orphan of a killed run, holding GPU memory): the box runner takes no trial. "" turns the check off.
     */
    foreignServers: string;
    /**
     * Machines a focus's trials run on ("local" or box names), e.g. {long: ["rig2", "rig3"]}: other runners leave
     * them queued (lib/runnerfair.ts eligible). A loom_try box overrides it within the list.
     */
    focusBoxes: Record<string, string[]>;
    /**
     * Trial spread (lib/spread.ts): a trial's guard regimes fan out to idle runners on other machines (each guard's two
     * arms on one machine, with its floors); perf never spreads. loom_try spread: "auto" | "off" | n machines.
     */
    spread: { enabled: boolean; guards: boolean; gate: boolean };
    /**
     * Harness auto-feed when a GPU is idle > idleMin and the queue is empty (lib/autofeed.ts, Item 2). Default off.
     */
    autoFeed?: { enabled: boolean; idleMin: number; siblings: string[]; siblingWindowH: number; calMaxAgeH: number };
    /** Soft box preference: treat loom_try `box` as a preference rather than a hard pin unless `pinBox: true`. */
    softBoxPreference?: boolean;
    /**
     * Whether the local machine may run timed stages (perf, perfFocus, guards, confirm, profile, card perf).
     * Default true; set false on thermally/power-limited laptops so local runs only timing-free stages (build, lint,
     * conc-lint, kernels/compile, spread gate correctness, scenarios) and every timed stage runs on enabled boxes.
     */
    localTimed?: boolean;
    /**
     * Optional target OS platform filter ("linux" | "windows", AMD GEAK v4 §1.2). When set, boxes whose
     * `platform` (default "linux") does not match are excluded from timed placement unless explicitly pinned.
     */
    targetPlatform?: "linux" | "windows";
    /**
     * Optional per-stage command timeouts in milliseconds (KernelBrain §5.2 Rung-1 hang guard; replaces hardcoded 1h cap).
     * Unset stages keep the 3_600_000 ms default.
     */
    stageTimeoutsMs?: Partial<Record<"build" | "compile" | "serveCheck" | "perf" | "confirm" | "guards" | "gate" | "profile", number>>;
  };
  /** remoteCommands: programs that run their work on another machine, not held during a timed stage. */
  /** maxSleepS: bash calls that wait by sleeping this long are refused (lib/guard.ts sleepWait; 0: off). */
  /**
   * diversify / escalate (lib/diversify.ts; 0 = off, the default): every `diversify` trials in a row without a keep the
   * result asks for a materially different mechanism or hot spot; from `escalate` on, for a companion from another
   * model family first. Notes, never refusals.
   */
  rules: { editBudgetBytes: number; loopLimit: number; maxBashTimeoutS: number; maxSleepS: number; streak: number; diversify: number; escalate: number; remoteCommands: string[] };
  /**
   * Workspace-local tool exclusion patterns (exact tool name or prefix glob like "mcp__lemonade__*"; Context-Cleanup Item 3).
   * Disables unused tools and their prompt guidelines in this workspace only; tools stay available everywhere else.
   */
  excludeTools?: string[];
  /**
   * System-prompt options (Context-Cleanup Item 7): `appendAgentsLoom: false` drops the redundant
   * `--append-system-prompt config/AGENTS.loom.md` addendum once its unique bullets live in `prompts/system.md`.
   */
  prompt?: { appendAgentsLoom?: boolean };
  /**
   * E7: Self-discovery A/B workspace mode (default enabled: false).
   * When enabled: turns external leads, scout, and research-round injection OFF and activates E1-E5
   * (formulation-first, knob invention, variant pool, N_eff collapse, K-Search/KOPE) for A/B testing
   * kept wins per rig3 GPU-hour (self-discovery vs lead-fed).
   */
  selfDiscovery?: {
    enabled: boolean;
    formulationFirst: boolean;
    knobInvention: boolean;
    variantPool: boolean;
    principleCollapse: boolean;
    kSearch: boolean;
  };
  /**
   * Opt-in experimental TRY features from kernelgen_reading_review_20261201.md (E6; all default false).
   * Reloads between trials only; never disrupts running trials.
   */
  experimental?: {
    /** PEAK (§3.2): enforce single spatial-region edits (prologue / mainloop / epilogue). */
    peakRegionEdits?: boolean;
    /** Kerncap (§5.1, arXiv:2605.03208): Loom-native pinned-input + byte-exact replay fixture verification. */
    kerncapFixture?: boolean;
    /** AsmEvo (§1.4): scoped hot-loop AMDGCN disassembly diff (s_waitcnt / v_mov / spill / WMMA deltas). */
    asmevoDisasmDiff?: boolean;
    /** AsmEvo (§1.4): variance-aware commit gate delta > max(eps, k * sigma). */
    asmevoVarianceGate?: boolean;
    /** Roofline with Compiler Artifacts (§1.7): static ISA/IMIX regime classification (bandwidth / compute / near-ridge). */
    rooflineCompilerClassifier?: boolean;
  };
  /** Leads from others' work (lib/leads.ts): how many to offer with each trial result (0 turns delivery off). */
  leads: {
    /**
     * The worker's view of the lead pool (redesign F3 retires it for research rounds): tool shows loom_lead, announce
     * posts a new lead that tops the ranking or is high-value. ownIdeasFirst 0 removes the own-ideas gate.
     */
    tool: boolean;
    announce: boolean;
    perDelivery: number;
    /** pull: leads wait to be asked for (loom_lead) and a result only says when some are relevant; push: offered with every result. */
    delivery: "pull" | "push";
    /** Own ideas (loom_note kind idea) for a hot spot before its leads open (0: off). */
    ownIdeasFirst: number;
    /** Trials shown as "recent" in the record by source. */
    window: number;
    /** At most this many lead trials in a row; then an own idea (0: no limit). */
    maxLeadStreak: number;
    /** Consecutive non-improving trials on a hot spot, bottleneck unchanged, after which its leads open regardless. */
    stuckAfter: number;
    /** ... and after which it is closed (masked) until a new champion. */
    closeAfter: number;
    /** A hot spot at this percent of its bandwidth roofline is masked in the ranking. */
    saturatedPct: number;
    /** A hot spot measured (loom_note kind ceiling) at this percent of its hardware ceiling or more is closed. */
    closedAtCeilingPct: number;
    /** Refuse a trial whose change is this similar (Jaccard of added lines) to a recent unkept one with the same env (0: off). */
    novelty: number;
    /** After this many trials, raise policy-review if leads win at least as often as own ideas. */
    reviewAfter: number;
    /** A lead with at least this expected end-to-end gain (or priority 1) skips the own-ideas gate. */
    bypassGainPct: number;
    /** A high-value lead left untried for this many trials raises a high-value-lead event. */
    highValueStaleTrials: number;
  };
  /**
   * Scouts (lib/scout.ts): `loom-pi scout` searches GitHub for the device and the hot kernels, and a cheap model
   * (pi provider/id) turns what it finds into checked lead cards.
   */
  scout: {
    model?: string;
    thinking: string;
    /** Names of the device as people write them ("gfx1151", "Strix Halo"): repository and PR search terms. */
    deviceTerms: string[];
    /** Repositories whose pull requests are searched. */
    repos: string[];
    /** What the device has and lacks, in prose: used to judge whether a technique fits. */
    deviceFacts: string;
    /** Drop techniques that change the model's outputs (requantized weights, KV or activation quantization, pruning,
     * sparse attention, changed sampling). On by default: a Loom port keeps the weights and the output exact. */
    lossless: boolean;
    /** Hardware a measured gain must come from to count as an expected gain here (besides deviceTerms). */
    comparableHardware: string[];
    perSearch: number;
    maxSources: number;
    maxSourceChars: number;
    timeoutS: number;
  };
  /** Supervision without a human watching the pane (docs/supervision.md, lib/events.ts, extensions/supervise.ts). */
  supervise: {
    /** Shell template run for events in notifyOn, with {type} and {text}, e.g. notify-send {type} {text}. */
    notify?: string;
    notifyOn: string[];
    /** At the end of a run with open queue items and no question, tell the agent to continue. */
    autoContinue: boolean;
    /** An inbox message sent with when "wake" (loom-pi tell --wake, non-urgent mail) waits at most this long for a wake-up. */
    wakeMaxHoldMin: number;
    /** Auto-continues in a row without progress (no new ledger row, no queue change) before raising stalled. */
    maxIdleContinues: number;
    /**
     * Keep the GPU fed: when a run ends with fewer than 2 trials in flight, none queued and no open question, tell the
     * agent once to prepare and submit the next candidate (lib/supervise.ts decideEnd). Once per progress state: after a
     * nudge without progress the end goes on as before (waiting, or idle).
     */
    keepFed: boolean;
    /** keepFed per machine: also nudge while fewer trials are queued or running than machines run trials (local + enabled boxes). */
    keepFedMachines: boolean;
    /** A run stopped by a transient provider error (content filter, 5xx, timeout, overloaded) is continued; 3 in 15 min raise stalled. */
    retryTransient: boolean;
    /** The transient-error ladder's heavier rungs: compact to a fresh context (3rd stop), then a new session (4th stop). */
    transientCompact: boolean;
    transientNewSession: boolean;
    /**
     * Back off after a transient provider error (lib/supervise.ts backoffMs): each rung of the ladder waits a jittered
     * firstMin..maxMin (minMin floor) instead of re-prompting at once, and the harness's other nudges (continue,
     * keep-fed, the compaction and reload resumes) wait until then too. A run that ends normally ends it. Off by default.
     */
    transientBackoff: { enabled: boolean; firstMin: number; minMin: number; maxMin: number };
    /** Continue and keep-fed messages say "profile first" when no loom_profile ran since the last keep or in the last 3 trials. */
    profileFirst: boolean;
    /** A single tool call running longer than this many minutes raises long-tool. */
    longToolMin: number;
    /** A trial running this many times its usual time raises stalled. */
    stallFactor: number;
    /**
     * Stall backstops (lib/supervise.ts trialStalls): a trial whose progress line has not changed for stallNoProgressMin
     * (not while it waits for the GPU) or that has run stallCeilingMin is stalled, whatever its expected duration.
     */
    stallNoProgressMin: number;
    stallCeilingMin: number;
    /** A blocking dialog in the pane unanswered for this many seconds raises a question. */
    dialogAfterS: number;
    /**
     * A loom_block (lane, halt, other) older than this many minutes raises one stalled event and is flagged in the
     * digest; younger, a block is a quiet `blocked` event, once per block (0: never stalled for its age).
     */
    blockStaleMin: number;
    /**
     * The stuck detector (lib/stuck.ts): the same call failing with the same error errorRepeats times in a row, the
     * same look lookRepeats times with nothing else done, or blockCycles loom_block calls within blockWindowMin with
     * nothing done in between get one steer naming the loop; stalled if it goes on.
     */
    /**
     * Never park (lib/neverpark.ts): a run that ends with nothing queued, running or awaited takes the next goal itself:
     * backlog (the queue, then backlogFile, relative to the workspace; each item claimed by one lane), hotspot (the
     * latest profile's top hot spot, once per champion), remeasure (a held-out re-measure of the champion, once per
     * champion; off: it spends GPU time nobody asked for); only then idle. A goal that changed nothing is not followed
     * by another.
     */
    neverPark: { enabled: boolean; backlog: boolean; backlogFile: string; hotspot: boolean; remeasure: boolean };
    /** This lane's "Done when": with it, a "DONE: summary" line ends the lane with queue-empty instead of more goals. */
    doneWhen?: string;
    stuck: { enabled: boolean; errorRepeats: number; lookRepeats: number; blockCycles: number; blockWindowMin: number };
    /**
     * The digest's stall flags (lib/digest.ts DigestThresholds, minutes; 0: off): a job past max(jobOverdueFactor x
     * its median, jobOverdueMin), the agent idle with nothing running (idleWakeMin: a wake-up for digest --wait;
     * idleMin: IDLE-NO-WORK), one tool call past toolMin. blockStaleMin is the block threshold.
     * wakeOn ("actionable"): what wakes `digest --wait` in this workspace: a new flag, the session going down, a new
     * champion, an event of a type in wakeEvents (lib/digest.ts DEFAULT_WAKE_EVENTS), a new verdict file under
     * verdictDirs (relative to the state directory); "any" is the old rule, any change of the line or any event.
     */
    digest: { jobOverdueMin: number; jobOverdueFactor: number; idleWakeMin: number; idleMin: number; toolMin: number; wakeOn: "actionable" | "any"; wakeEvents: string[]; verdictDirs: string[] };
    /** Start `loom-pi scout` on a plateau or when the hottest kernel changes (needs scout.model). */
    autoScout: boolean;
    scoutEveryMin: number;
    /** A requested reload waits at most this long for a cold-cache moment (lib/supervise.ts reloadDue). */
    reloadMaxDelayMin: number;

    /** Also run the scouts every this many hours (0: only on a plateau or a new hottest kernel). */
    scoutEveryH: number;
    /** The scout command (a shell template; {harness} is this package's root). */
    scoutCmd: string;
    /** A companion model woken by events, which may steer with evidence, start scouts, or tell the user. */
    overseer: { enabled: boolean; companion: string; on: string[]; minIntervalMin: number };
  };
  /**
   * The ranker (lib/ranker.ts): a companion that forecasts each open candidate's gain, run on new leads or ideas, a
   * champion change, and every everyH hours, at most once per minIntervalMin; explore scales the bonus for lever
   * classes tried little.
   */
  ranker: { enabled: boolean; companion: string; everyH: number; minIntervalMin: number; maxCandidates: number; explore: number };
  /** The agent's system prompt (lib/prompt.ts): prompts/system.md, or a workspace file. */
  prompt: { enabled: boolean; file?: string };
  /** The stack (lib/stack.ts): parked exact changes are queued as one trial once their estimates reach triggerMdes x the MDE. */
  /**
   * dedupe: a measured change that already contains two or more parked ones (a stack submitted by hand) or is contained
   * in one is not parked again, and one that contains exactly one parked change supersedes it (lib/stack.ts stackRelation).
   */
  stack: { triggerMdes: number; dedupe: boolean };
  /** The research planner (lib/research.ts): writes the brief a scheduled scout run executes. */
  research: { enabled: boolean; companion: string; maxSearches: number };
  /** The opportunity map (lib/opportunity.ts): the draft depth, and the acceptance to aim at without a target. */
  /** goalPct: a bound at least this large becomes a lever goal in the work queue (lib/levergoals.ts). */
  opportunity: { draftDepth: number; acceptanceGoal: number; goalPct: number };
  /** loom-pi resume: re-measure the champion after a pause this long, or after anything changed, with this many runs. */
  resume: { reanchorAfterH: number; reanchorRuns: number };
  /** box: job_start may run a job on a configured box (scripts/box-job.mjs); its end wakes the agent like any job. */
  /** box: job_start box: NAME (F4.1). pollNudge: after `turns` consecutive turns of only status/log checks while a job or trial runs, tell the worker once to end its turn (F4.4). */
  /** The user's work queue (lib/workqueue.ts): refuseRecipes refuses an item whose detail is a numbered step-by-step recipe (F5). */
  queue: { refuseRecipes: boolean };
  /** asyncFinish (default on): loom_finish runs as a background job (scripts/finish-run.mjs) and returns at once. */
  /**
   * coalesce (lib/jobcoalesce.ts): clean completions of CPU jobs wait up to windowS for other running jobs and reach the
   * worker as one message; failures and GPU or box jobs never wait. 0 or enabled false: every completion at once.
   */
  /**
   * defaultWaitS: job_status with a name and no wait waits this long for the job (0: answers at once; default 120: a
   * named status with no wait answered at once 1,489 times in 5 days, each an extra request). Any wait ends
   * early, with a one-line reminder at most every 10 min, while a machine is idle with nothing queued for it or fewer
   * trials are in flight than machines (the GPUs must not idle while the agent waits on a job).
   */
  /**
   * maxWaitS: the longest job_status wait. Each return from a wait is a request on the whole context, usually uncached
   * after a long wait, so one long wait beats several 15-minute ones (docs/cost-analysis-2026-12.md).
   */
  /**
   * admission (lib/admission.ts): a local job is refused while MemAvailable is under minMemAvailableGiB (16) or the
   * RAM-backed tmpDir (/tmp) is over maxTmpUsedPct (50) full, naming the user's biggest /tmp entries, with an infra event; the
   * workspace's .loom-distro/tmp loses entries untouched for pruneTmpH (24). Default on: the 2026-12-08 fleet OOM.
   */
  jobs: { box: boolean; asyncFinish: boolean; defaultWaitS: number; maxWaitS: number; memoryMaxGB: number | string; scratchDir: string; minTmpFreeGiB: number; pollNudge: { enabled: boolean; turns: number }; coalesce: { enabled: boolean; windowS: number }; admission: AdmissionCfg };
  /**
   * Research rounds (lib/researchround.ts, redesign F3): one Opus call that writes at most maxEntries checked entries
   * (fact, closed door, mechanism; source, bound, falsification rung) to `knowledge`, every everyH hours or for a
   * question (loom-pi research --question). Closed loop: tell sends the worker the new entries and the top 3 ranked bets;
   * feedback lets a trial that cites a technique (loom_try idea: T5) update it; a new technique with a gain of autoGoalPct
   * or more is a proposal event with the queue command, which the orchestrator may run without asking.
   */
  researchRounds: { enabled: boolean; everyH: number; /** A round is also due after this many trials since the last kept champion (0: off). */ plateauTrials: number; maxPerDay: number; model: string; effort?: string; maxEntries: number; knowledge: string; autoGoalPct: number; tell: boolean; feedback: boolean; timeoutS: number };
  /**
   * ETA-bounded keep-warm (lib/keepwarm.ts, extensions/keepwarm.ts; redesign F4.5): answer pi's cache_warming_decision
   * with warm while the worker waits idle for a trial or job ending within maxWaitMin (at most maxWarms per wait), stop
   * otherwise and for the session once more than maxMissPct of refreshes (after minWarms) missed. Needs pi's
   * cacheWarming setting and a promptCache lifetime on the worker's model (the cadence is 90% of it).
   */
  /**
   * maxRunningWarms: while the worker runs (a long tool call), at most this many of pi's own warms per stretch without a
   * real request, then pi's warmer stops until the next request. On one measured gateway a quarter of warms miss and rewrite
   * the whole prompt (~$0.92 at 300k tokens), so a warm averages ~$0.27 against one ~$0.92 miss: warming pays only for
   * gaps of about three warms (2025-11-25: 43 warms in one 45-min tool call cost $11.70 to save one $0.92 miss).
   */
  keepWarm: { enabled: boolean; maxWaitMin: number; maxWarms: number; maxMissPct: number; minWarms: number; maxRunningWarms: number };
  /** Large tool results: head, error lines and tail in the context, the full text on disk (lib/spill.ts). */
  spill: SpillCfg;
  /** status: a COST TODAY section in loom-pi status (lib/cost.ts); prices: $/M per "provider/model", over pi's models.json. */
  /**
   * The event-driven orchestrator (lib/orchestrator.ts): one wake-up per batch of these events (and every
   * auditEveryH hours), at most maxWakeupsPerHour; playbook is a workspace file in its prefix. Models in `provider/id`
   * form run via `pi`; bare aliases run via `claude -p`. No default: model falls back to piModel.
   */
  orchestrator: { enabled: boolean; model: string; effort?: string; events: string[]; auditEveryH: number; maxWakeupsPerHour: number; playbook: string; timeoutS: number };
  cost: { status: boolean; prices: Record<string, { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }> };
  /**
   * One lock per GPU (lib/gpulock.ts, redesign F8). enabled: the harness's own GPU users (trial runners, job_start gpu)
   * take it; the CLI (loom-pi gpu) works either way. share: non-timing work may share a GPU with other non-timing work.
   * gpus: the lock names (default: local plus every configured box).
   */
  /** maxWaitMin: a waiter waiting longer goes ahead of higher priorities (lib/gpulock.ts; 0: off). */
  /**
   * lockOnly: machines without a box entry or a runner (the Windows win-rig-02..05) that lanes still queue for, through
   * `loom-pi gpu acquire|release|status NAME`, instead of claiming them by broadcast mail (neon A4).
   */
  /** refuse: work a GPU must refuse (lib/gpulock.ts GpuRefusal), e.g. a model too large for the local GPU's host. */
  gpuLocks: { enabled: boolean; share: boolean; maxWaitMin: number; gpus?: string[]; lockOnly?: string[]; refuse: GpuRefusal[] };
  /**
   * A Claude Code agent started here by `loom-pi pane new --kind claude` (an overseer): autoCompactWindow (200000; 0: not
   * set) goes into its environment as CLAUDE_CODE_AUTO_COMPACT_WINDOW, Claude Code's auto-compact window in tokens
   * (100k to 1M; it takes precedence over the autoCompactWindow setting). Overseers compacted only at ~970k and re-read a
   * median 467k context per request (2026-12-06..10); a 200k window was estimated at about half their cost.
   */
  claudeAgent: { autoCompactWindow: number };
  /**
   * Keeping machine leases alive (`loom-pi lease keep`, lib/leases.ts; nothing configured: it does nothing). list: a
   * command printing the leases held, `MACHINE EXPIRES` per line (ISO time, UTC when it has no zone) or a JSON array of
   * {machine, expires}; listPattern: a regex with named groups machine and expires to read another format; extend: a
   * command with {machine} and {hours}; marginMin: extend when less is left; extendHours; machines: machines to keep
   * besides gpuLocks.lockOnly and those with a held GPU lock. It never takes or gives back a lease.
   */
  leases: { list?: string; listPattern?: string; extend?: string; marginMin: number; extendHours: number; machines: string[] };
  /**
   * The "cli" transport (lib/transport-cli.ts): machines the harness reaches only through an external CLI that starts a
   * detached job, waits for it and fetches its files (a lab CLI for leased machines is the example in
   * templates/recipes/qwen4/).
   * machines: per box name, the CLI's argv templates (CliMachine). waitChunkS: one `wait` call's timeout; the step's
   * own timeoutS bounds the total. lockTimeoutMin: how long a step queues on the box's GPU lock before it gives up
   * (exit 7, busy). fetchDir: where fetched files land (default <stateDir>/cli-fetch). Used only by recipes that name
   * transport "cli", so nothing changes for a lane that does not.
   */
  cli: { machines: Record<string, CliMachine>; waitChunkS: number; lockTimeoutMin: number; fetchDir?: string };
  /**
   * job_start box: on a safeRun box (scripts/box-run.mjs). maxQueuedPerLane (2; 0 off): a lane's queued runs per box
   * device, more are refused at once (exit 7) instead of flooding the queue. shortS (180): a run with timeoutS at or
   * under it goes ahead of longer ones of its priority until they age (gpuLocks.maxWaitMin). deepPreflight (on): before
   * queueing, also check cd targets, interpreters, sourced files, scripts a shell script names and a python script's
   * arguments (lib/boxrun.ts deepPreflightScript); off: scripts exist and parse only. lookAhead (on): job_start box tells
   * the agent to prepare and queue its next candidate while this one runs, and box-run's CPU-loading checks (argument
   * check, dry run) wait for the run's own turn while another timing run holds the box. screen (off until the replay,
   * tools/screen-replay.mjs, says it changes no verdict on the lanes' ledgers): a request's screen command runs first
   * under the same lock and rejects (exit 8) when no metric's best pair + slackPct reaches barPct (lib/screen.ts).
   */
  /**
   * fill (off): when a box's queue has been empty idleMin (2) minutes, the next of `items` ({name, box, cmd, device?,
   * timeoutS?, results?}: champion re-measure, profiling sweeps, held-out confirmations) runs as job boxfill-NAME behind
   * every other waiter, one item per empty spell (lib/boxfill.ts).
   */
  boxRun: { maxQueuedPerLane: number; shortS: number; deepPreflight: boolean; lookAhead: boolean; screen: { enabled: boolean; barPct: number; slackPct: number }; fill: FillCfg };
  /**
   * Laptop <-> box traffic (home network data cap, user 2026-11-26; scripts/box-exec.mjs). delta: a new package or trial
   * tree is sent as an rsync delta against packages already on that box (and the last tree shipped there, kept as
   * trees/.basis): unchanged files are copied box-side and changed ones sent as differences, not whole (a package is
   * ~16 MB, a delta 0.2-2.6 MB). log: every transfer's bytes each way go to STATE/box/NAME/traffic.jsonl.
   */
  transfer: { delta: boolean; log: boolean };
  /**
   * Release from a clean tree (lib/release.ts): commands.release runs in a detached git worktree of the workspace at the
   * champion's commit ({tree}), with `copy` (workspace-relative, usually gitignored: the prepared pub/, the gates
   * evidence) copied in, then removed. The shared workspace almost always holds other agents' edits, which the push
   * tool refuses.
   */
  /**
   * refuseGateFiles (default on): a release whose card (pub/) holds the gates' scratch files (spec_check.py's
   * model_target.json, model_depth{D}.json) is refused: they are not cards (no origins, no hand-added presets) and leaked
   * to both models' dev branches. hf_shadow.py --skip-gate-files in the finish's card step keeps them out.
   */
  releaseTree: { enabled: boolean; copy: string[]; refuseGateFiles: boolean };
  /**
   * Autonomous release (lib/autorelease.ts): when the champion changes and minHours passed since the last release to
   * `target` (or a primary metric rose minGainPct), the harness runs the finish stages on the champion's package and then
   * `loom-pi release <target>`, writes devtest's job file (devtest.inbox/<sha>.md) and pings devtest.pane. Failures raise
   * release-failed; an environmental one is retried once.
   */
  /**
   * loom_finish (lib/status.ts): {finishdir} in a finish command is a fresh directory per run, dir/<label>-<runid>
   * (workspace-relative dir), with a DONE file (verdict, champion, package, stages) once the run is over: whatever a
   * finish records (gates, re-recorded references) is never rewritten while someone copies it.
   */
  finish: { dir: string };
  /**
   * Fast-track a clear win (lib/fasttrack.ts): a primary resolved better with its CI lower bound >= max(minLowerPct,
   * floorMult x the box's floor) and no resolved loss stops perf at an interim look (99% at 3 pairs, 95% from 6), skips
   * autoRelease.minHours, and its finish takes the GPU at "release" priority. No quality step is skipped.
   */
  fastTrack: { enabled: boolean; minLowerPct: number; floorMult: number };
  /**
   * A trial whose lever names "transfer from <sibling>/<trial>" reports the share of that trial's measured gain it
   * reproduced here, and flags a share under minPct (lib/transfer.ts). Off by default.
   */
  transferCheck: { enabled: boolean; minPct: number };
  /**
   * Option inventory (lib/options.ts, `loom-pi options`): loom-serve flags the workspace leaves at their default, each
   * wanting a recorded verdict; `scan` adds workspace files to read for the flags it sets. Off by default (no status line).
   */
  options: { enabled: boolean; scan: string[] };
  /**
   * Automatic shared closed-door lever log (user request 2026-11-28, lib/closeddoors.ts; process fix, never blocks).
   * Concluded rejected/worse/noise trials append to `file` (default `.loom-distro/closed-doors.jsonl`); sibling
   * workspaces listed in `share` are also consulted (matching families). Surfaced in post-compaction resume,
   * loom_status / NEXT BY EXPECTED GAIN, and loom_try preflight/result as informational prior attempts.
   * `conditions` (default off) also records what was held fixed (SDK version, the champion's related knobs) and tags a
   * door re-openable once those have changed.
   * `notes` (default on; lib/levernotes.ts): the path lanes actually use since 11-30. A `loom_note kind:"lever"` with
   * outcome rejected appends a door (family, stage, effect, HELD-FIXED / NEGATIVES / DISPROOF lines, roof figure), and a
   * lever or idea whose family matches a door (own log plus `share`) gets the door's text and "what differs?" back.
   * Soft, never a refusal; independent of `enabled`, which governs the loom_try path and the status listings.
   */
  closedDoors: { enabled: boolean; file?: string; share: string[]; conditions: boolean; notes: boolean };
  /**
   * Leaving dead directions on time (lib/levernotes.ts; soft advice on loom_note and loom_implement, never a refusal).
   * roofHeadroomPct: warn before a build when the target kernel's latest %-of-roof leaves less headroom than this (0:
   * off). streak: after this many non-keeps in a row in the lane, the next lever comes from another family or source
   * class, or carries a "new mechanism" paragraph (0: off). familyRejects within familyWindowH hours in one family
   * (own log plus share) does the same for that family (0: off). aucWindowH: the window of the champion-curve AUC in
   * loom-pi status.
   */
  leverRules: { roofHeadroomPct: number; streak: number; familyRejects: number; familyWindowH: number; aucWindowH: number };
  /**
   * Cross-project recipe memory (lib/recipes.ts): a kept lever note appends a one-line recipe to `file` (default
   * ~/.cache/loom-kb/recipes.jsonl), and loom_status lists other workspaces' recipes for the same kernel or model family.
   */
  recipes: { enabled: boolean; file?: string };
  /** loom_submit (lib/recipe.ts, docs/submit.md): `recipes` by name. None: no loom_submit, nothing changes. */
  submit: {
    recipes: Record<string, unknown>;
    /**
     * Fold routine mail into submit verdicts (docs/submit.md "Mail and locks while a submission runs"): while a
     * loom_submit or shootout item is in flight, non-urgent mail waits (up to mailHoldMaxMin) and rides on the verdict
     * message as a compact summary instead of waking the lane on its own. Urgent mail is never held. Default on: it
     * only acts while a recipe item is in flight.
     */
    foldMail: boolean;
    /** The longest non-urgent mail waits while a recipe item is in flight (minutes; default 240). */
    mailHoldMaxMin: number;
    /**
     * The git repo candidates are committed in, when it is not the workspace (a lane whose workspace holds only its
     * config and notes, its code in a clone elsewhere); relative to the config's directory. Default: the workspace.
     */
    repo: string;
  };
  /** The release's Hugging Face commit message (lib/hfmessage.ts): "off", "sonnet" (claude), or a pi `provider/id` model, or "on" (piModel) rewrites past changes' mechanisms into plain sentences. */
  hfMessage: { rewrite: "off" | "on" | "sonnet" | (string & {}) };
  /**
   * holdWhileTesting (user decision 2026-11-26): release only when no trial (or stage task) has been running or queued
   * for 10 continuous minutes, then the current champion once after its full finish; minHours/minGainPct do not apply.
   */
  /**
   * main (USER POLICY 2026-11-26): after a dev release, scripts/main-promote.mjs checks that package (full gates,
   * self-consistency, a measured gain over main on `box`) and pushes it to main with commands.release.main.
   */
  autoRelease: {
    /**
     * batch: promote once minReleases dev releases have accumulated since the last main, or maxHours have passed with at
     * least one (lib/numericgate.ts mainBatchDue); without it, every dev release goes through the main checks.
     */
    /**
     * primary / anyPrimaryWins: main's perf_vs_main decides on these (default measure.primary / measure.anyPrimaryWins),
     * so a long-context win (pf32k, dec32k) can promote. perfExtra: perf command templates run after commands.perf in
     * every round of both arms, their metrics merged (the long-context run that reports them).
     */
    main?: { enabled: boolean; box?: string; minGainPct?: number; pairs?: number; selfConsistency?: string; batch?: { minReleases?: number; maxHours?: number }; primary?: string[]; anyPrimaryWins?: boolean; perfExtra?: string[]; standIn?: MainStandIn };
    /**
     * autoRelease's finish on a box (lib/finishbox.ts): when the local GPU has been held this long (afterMin) and one of
     * these boxes is free, the finish stages named in `stages` run there through box-exec (each value: that stage's
     * command for the box, with the box's {python} {venv} {skills}) at release priority, and the box's {finishdir} is
     * copied back; the other stages (card-evidence) run here. Off without boxes.
     */
    finishBoxes?: { boxes: string[]; afterMin?: number; stages: Record<string, string> };
    /**
     * Release the newest FINISHED champion when the current one has no passing finish yet (lib/autorelease.ts
     * finishedCandidate): kept, an improvement over the last dev release (minGainPct), its package still there, clean,
     * and its programs_sha256 equal to its finish's record. The next tick goes on with the newer champion. Off by
     * default; not with holdWhileTesting.
     */
    releaseFinished?: boolean;
    enabled: boolean; holdWhileTesting: boolean; minHours: number; minGainPct: number; target: "dev"; devtest: { inbox: string; /** tmux pane (%N), or herdr pane id or agent name (lib/mux.ts). */ pane?: string } };
  /**
   * Absolute quality (docs/redesign-2026-11-25.md F1). championCheck: run commands.gate on the champion when this
   * session starts and whenever the gate (its command or the files it names) changed, and raise champion-failed if
   * the champion fails it: a gate that only compares with a champion sharing the defect cannot see it.
   */
  quality: {
    championCheck: boolean;
    /**
     * gateControl (default on): when a trial's gate or scenarios crash (a non-zero exit without a verdict), the same
     * command runs on the champion with the champion's source. If the champion fails too, the environment is at fault
     * (a missing file on a box, a missing tool, a refused connection): the trial is unmeasured, never rejected, and an
     * "infra" event is raised. If the champion passes, the crash is the candidate's and it is rejected.
     */
    gateControl: boolean;
    /**
     * cleanChoices (default off): a kept trial whose package took registered generator choices from the environment
     * (generator.dirty_choices, which the publish tools refuse) gets them registered in the knowledge base's model node
     * (loom-kb/model/<slug>; kb: the loom-kb root, default skillsDir/loom-kb) and its package rebuilt clean
     * (lib/cleanchoices.ts). commands.build must pass --slug <slug>.
     */
    cleanChoices: { enabled: boolean; slug?: string; kb?: string };
    /**
     * Changes that need the user (lib/needsuser.ts): a winning trial matching a rule (new kernels, its knobs, or its
     * text) is not kept but waits for loom-pi approve/decline with its measurements. A design brief's "needs the user".
     */
    needsUser?: Array<{ name: string; reason: string; kernels?: string; env?: string; text?: string; until?: "numericGate" }>;
    /**
     * The strict quality gate (lib/numericgate.ts, docs/numeric-gate.md; default off): run before every dev -> main
     * promotion on the dev head, against the exact build of its own tree and the current main; on a failure the dev
     * releases since the last main are bisected, main is held and a revert-or-fix item is opened.
     */
    numericGate?: NumericGateConfig;
    /** Evidence store (lib/evidence.ts): a note or hypothesis quoting a quality number must name its artifact, which is hashed. */
    evidence: boolean;
    /**
     * lint: a lint stage right after the build (lib/lint.ts, or commands.lint): a concurrent-launch alias hazard or an
     * approximate op the champion does not have rejects the trial with the file:line. exactKernels: kernel names where
     * approximate math is a finding; twins: kernel pairs that must use the same math.
     */
    lint: boolean;
    /** Absolute static command.concurrent RAW/WAR & multi-launch child lint (lib/conclint.ts, K0). Default off. */
    concLint: boolean;
    /** Promotion-batch determinism suite (lib/determinism.ts, Prevention Part 2 / PROPOSAL.md T3/P3/P5/P8). Default off. */
    determinism?: { enabled: boolean; arms: Array<"serial-diff" | "dirty-server" | "prefix-cache-off" | "repeat-run">; serialEnv: Record<string, string> };
    exactKernels: string;
    twins: Array<[string, string]>;
  };
  /** Model (pi `provider/id`, or a claude alias) for the pi-backed harness roles: built-in companions, orchestrator,
   * research rounds and hfMessage.rewrite "on". No default: a role that runs without it (or its own model) fails.
   * Also the main agent's model when `loom-pi pane new` starts it without `--model` (a `provider/id` only). */
  piModel: string;
  /** pi thinking level for the main agent when `loom-pi pane new` starts it without `--thinking` ("": pi's own). */
  thinking: string;
  /** Named companions: other models the agent can consult (see lib/companion.ts). Merged over the built-ins. */
  companions: Record<string, Record<string, unknown>>;
  /**
   * loom_implement (extensions/companion.ts): the main agent hands a decided change to the implementer companion
   * (companions.implementer: its model, effort, timeout; default piModel). Off: the tool and its guidance are gone.
   */
  implement: { enabled: boolean };
  /**
   * Lane workspaces this main agent drives (lib/tracks.ts): name -> directory (relative to this workspace in the file,
   * absolute here). job_start, job_status, job_stop, loom_note and loom_implement take `track` to act there.
   */
  tracks: Record<string, string>;
  /**
   * What a harness lane (loom-pi DIR) loads of the user's global pi packages (lib/laneisolation.ts). Default
   * "deny-interactive" with deny ["pi-cached-compaction", "pi-distro:extensions/memory.ts"]: the memory capture's
   * "Remember this?" dialog froze lanes 23 times and the cached compaction replaces the harness's handoff.
   */
  lane: LaneCfg;
  /**
   * Foreign dialogs a lane answers itself (lib/dialogs.ts, extensions/dialogs.ts): a select or confirm whose title
   * matches a rule gets the rule's safe answer after afterS seconds and one incident event. Default on, afterS 20 (under
   * supervise.dialogAfterS, so an answered dialog never raises a question), rules: pi-distro's memory capture -> "No".
   */
  dismissDialogs: DismissCfg;
  compaction: {
    enabled: boolean;
    softTokens: number;
    hardTokens: number;
    minTurnsBetween: number;
    checkpointTimeoutTurns: number;
    /** Without a handoff this many turns after the checkpoint, it is sent once more (lib/compaction.ts decide). */
    checkpointResendTurns: number;
    /** The only compaction without a finished handoff, with the ledger summary; keep it under pi's auto-compaction. 0: none. */
    emergencyTokens: number;
    /** Compact while idle before a wait longer than the cache lives, from this much context (0: never). */
    beforeWaitTokens: number;
    /** How long the agent model's prompt cache lives, minutes. */
    cacheTtlMin: number;
    /** Resume the agent after a compaction while idle too (not only mid-run), unless its handoff says "BLOCKED: reason". */
    resumeIdle: boolean;
  };
}

const expand = (p: string, home: string) => (p === "~" ? home : p.startsWith("~/") ? path.join(home, p.slice(2)) : p);

export function resolveConfig(raw: Record<string, any>, base: { cwd: string; home?: string }): LoomConfig {
  const home = base.home ?? os.homedir();
  const ex = (v: unknown, dflt: string) => path.resolve(base.cwd, expand(String(v ?? dflt), home));
  const workspace = ex(raw.workspace, ".");
  const stateDir = ex(raw.stateDir, path.join(workspace, ".loom-distro"));
  const venv = ex(raw.venv, "~/loom/.venv");
  const skillsDir = ex(raw.skillsDir, path.join(base.cwd, ".agents/skills"));
  // The lock root shared with other workspaces on this machine (lib/lockroot.ts); default: this state directory.
  const locksRoot = raw.locks?.root ? ex(raw.locks.root, stateDir) : stateDir;
  registerLockRoot(stateDir, locksRoot);
  registerGpuRefusals(stateDir, Array.isArray(raw.gpuLocks?.refuse) ? raw.gpuLocks.refuse : []);
  const sdEnabled = Boolean(raw.selfDiscovery?.enabled);
  const selfDiscovery = {
    enabled: sdEnabled,
    formulationFirst: raw.selfDiscovery?.formulationFirst ?? sdEnabled,
    knobInvention: raw.selfDiscovery?.knobInvention ?? sdEnabled,
    variantPool: raw.selfDiscovery?.variantPool ?? sdEnabled,
    principleCollapse: raw.selfDiscovery?.principleCollapse ?? sdEnabled,
    kSearch: raw.selfDiscovery?.kSearch ?? sdEnabled,
  };
  return {
    locks: { root: locksRoot },
    gpuShare: Number(raw.gpuShare ?? 1) > 0 ? Number(raw.gpuShare ?? 1) : 1,
    workspace,
    model: String(raw.model ?? path.basename(workspace)),
    piModel: String(raw.piModel ?? ""),
    thinking: String(raw.thinking ?? ""),
    source: Array.isArray(raw.source) ? raw.source.map(String) : ["."],
    protect: Array.isArray(raw.protect) ? raw.protect.map(String) : [],
    hidden: Array.isArray(raw.hidden) ? raw.hidden.map((p: unknown) => path.resolve(String(p))) : [],
    sourceIgnore: ["__pycache__/", "*.pyc", ...(Array.isArray(raw.sourceIgnore) ? raw.sourceIgnore.map(String) : [])],
    features: { ...(raw.features ?? {}) },
    venv,
    python: ex(raw.python, "~/loom/.tools/bin/python"),
    skillsDir,
    siblings: Array.isArray(raw.siblings) ? raw.siblings.map((s: string) => s.replace(/^~(?=\/|$)/, os.homedir())) : [],
    stateDir,
    traceDir: ex(raw.traceDir, path.join(stateDir, "trace")),
    ledgerPath: ex(raw.ledgerPath, path.join(stateDir, "experiments.jsonl")),
    port: Number(raw.port ?? 8121),
    commands: { ...(raw.commands ?? {}) },
    budgets: { vgpr: 216, ldsBytes: 65536, minOccupancyPct: 0, ...(raw.budgets ?? {}) },
    noiseFloorPct: Number(raw.noiseFloorPct ?? 1),
    thermal: { maxStartC: 60, timeoutS: 600, ...(raw.thermal ?? {}) },
    gpu: {
      busyPercent: 30,
      busyWaitS: 120,
      queueWaitMin: 30,
      sysfsBusy: "/sys/class/drm/card1/device/gpu_busy_percent",
      markers: [path.join(workspace, "state/qualify.running"), path.join(workspace, "state/finalize.running")],
      ...(raw.gpu ?? {}),
    },
    memory: { headroomGiB: 8, waitTimeoutS: 120, ...(raw.memory ?? {}) },
    agent: { location: "remote", warm: true, startTimeoutS: 300, ...(raw.agent ?? {}) },
    profile: { when: "keep", top: 4, shiftPct: 8, shiftStepPct: 0.5, reps: 1, ...(raw.profile ?? {}), scenarios: { default: "dec", decode: "dec", prefill: "pf8k", all: "dec", ...(raw.profile?.scenarios ?? {}) }, ...(raw.profile?.roofline ? { roofline: ex(raw.profile.roofline, raw.profile.roofline) } : {}) },
    measure: {
      looks: [3, 6, 10],
      armDiffC: 8,
      outlierPct: 3,
      maxRemeasure: 2,
      extendTo: 0,
      guardMaxPairs: 4,
      guardExtendPairs: 0,
      perfMaxPairs: 10,
      warm: false,
      primary: [],
      focusPrimary: {},
      varySeed: "off",
      focusAnyWin: true,
      seedBase: 42,
      ignore: [],
      ...(raw.measure ?? {}),
      kernelProxy: { enabled: false, e2ePairs: 4, ...(raw.measure?.kernelProxy ?? {}) },
      confirm: { ceilingPct: 10, rounds: 4, agreePct: 25, absTolPp: 2, ...(raw.measure?.confirm ?? {}) },
      verifyOnPromotion: { enabled: false, batchKeeps: 3, maxHours: 2, tripwireGuards: ["heldout", "tripwire-greedy", "tripwire"], ...(raw.measure?.verifyOnPromotion ?? {}) },
      audit: { everyKeeps: 5, rounds: 6, ...(raw.measure?.audit ?? {}) },
      guards: Array.isArray(raw.measure?.guards) ? raw.measure.guards.map((g: any) => ({ marginPct: 2, pairs: 2, ...g })) : [],
    },
    boxes: Array.isArray(raw.boxes) ? raw.boxes.map((b: any) => ({ sshArgs: [], sshBin: "ssh", pathMap: {}, vars: {}, remote: ["perf", "perfFocus", "gate", "profile", "scenarios", "guards"], enabled: true, ...b })) : [],
    devlab: {
      enabled: false,
      candidateRepo: "",
      baselineRepo: "",
      baselineRevision: "main",
      skillsRepoPath: "",
      skillsGithubRepo: "loom-fun/loom-skills",
      prLabel: "devlab-debug",
      branchPrefix: "exp/loom-distro-",
      fallbackBox: "",
      maxRunningJobs: raw.devlab?.maxRunningJobs ?? raw.devlab?.maxConcurrentJobs ?? 8,
      maxQueuedJobs: raw.devlab?.maxQueuedJobs ?? 12,
      poolSize: raw.devlab?.poolSize ?? 9,
      overnightCaps: { maxRunningJobs: 8, maxQueuedJobs: 12, ...(raw.devlab?.overnightCaps ?? {}) },
      morningCaps: { maxRunningJobs: 6, maxQueuedJobs: 8, ...(raw.devlab?.morningCaps ?? {}) },
      rushCaps: { maxRunningJobs: 3, maxQueuedJobs: 4, ...(raw.devlab?.rushCaps ?? {}) },
      maxConcurrentJobs: raw.devlab?.maxConcurrentJobs ?? raw.devlab?.maxRunningJobs ?? 8,
      maxJobsPerPr: 3,
      pickupDeadlineMin: { critical: 45, perf: 130, exploratory: null, ...(raw.devlab?.pickupDeadlineMin ?? {}) },
      poolDownMin: 30,
      raceCriticalPath: true,
      dispatchEarly: true,
      sdk: "0.3.0",
      llamacpp: "b1394",
      llamaSpec: "",
      funnel: "two-stage",
      routes: ["trial-ab", "gates", "determinism", "multisession"],
      autoCleanup: true,
      keepChampionBranches: 2,
      ...(raw.devlab ?? {}),
      lanes: devlabLanes(raw.devlab?.lanes, (v) => ex(v, "")),
      devices: Object.fromEntries(Object.entries(raw.devlab?.devices ?? {}).map(([k, d]: [string, any]) => [k, { aliases: [], runnerLabels: [], ...(d ?? {}) }])),
    },
    releaseLanes: Object.fromEntries(Object.entries(raw.releaseLanes ?? {}).map(([k, l]: [string, any]) => [k, {
      llamaRef: "", gateSteps: [], maxSessionMin: 0, cardSessionsRequired: 0, ...(l ?? {}),
      workspace: l?.workspace ? ex(l.workspace, "") : "",
      alert: l?.alert?.file ? { file: ex(l.alert.file, "") } : {},
    }])),
    trial: {
      async: "auto",
      maxInFlight: 2,
      deliverAs: "steer",
      sdkPreflight: true,
      runnerLingerMin: 0,
      foreignServers: "loom-serve|llama-server",
      focusBoxes: {},
      ...(raw.trial ?? {}),
      spread: { enabled: false, guards: true, gate: true, ...(raw.trial?.spread ?? {}) },
      autoFeed: { enabled: false, idleMin: 5, siblings: [], siblingWindowH: 48, calMaxAgeH: 24, ...(raw.trial?.autoFeed ?? {}) },
    },
    rules: { editBudgetBytes: 8192, loopLimit: 12, maxBashTimeoutS: 900, maxSleepS: 60, streak: 3, diversify: 0, escalate: 0, remoteCommands: [...REMOTE_PROGRAMS, ...boxWrappers(raw)], ...(raw.rules ?? {}) },
    ...(Array.isArray(raw.excludeTools) ? { excludeTools: raw.excludeTools.map(String) } : {}),
    ...(raw.prompt ? { prompt: { appendAgentsLoom: raw.prompt.appendAgentsLoom !== false } } : {}),
    selfDiscovery,
    ...(raw.experimental ? { experimental: { ...raw.experimental } } : {}),
    leads: { tool: true, announce: false, perDelivery: 0, delivery: "pull", ownIdeasFirst: 2, window: 6, maxLeadStreak: 2, stuckAfter: 3, closeAfter: 6, saturatedPct: 85, closedAtCeilingPct: 95, novelty: 0.95, reviewAfter: 20, bypassGainPct: 5, highValueStaleTrials: 3, ...(raw.leads ?? {}), ...(sdEnabled ? { tool: false, announce: false, perDelivery: 0 } : {}) },
    scout: {
      // Some gateways take only none, high or max for a given model; high keeps the verifier strict.
      thinking: "high",
      deviceTerms: [],
      repos: ["ggml-org/llama.cpp", "ROCm/aiter", "ROCm/rocm-libraries", "triton-lang/triton"],
      deviceFacts: "",
      lossless: true,
      comparableHardware: ["gfx11", "gfx115", "strix halo", "rdna3", "rdna 3", "rdna3.5", "radeon 8060s", "8060s", "radeon 890m", "7900 xtx"],
      perSearch: 10,
      maxSources: 20,
      maxSourceChars: 60_000,
      timeoutS: 600,
      ...(raw.scout ?? {}),
      ...(sdEnabled ? { model: undefined } : {}),
    },
    companions: { ...(raw.companions ?? {}) },
    implement: { enabled: true, ...(raw.implement ?? {}) },
    lane: laneCfg(raw.lane),
    dismissDialogs: { enabled: true, afterS: 20, rules: DEFAULT_DISMISS_RULES, ...(raw.dismissDialogs ?? {}) },
    tracks: Object.fromEntries(Object.entries((raw.tracks ?? {}) as Record<string, string>).map(([k, v]) => [k, path.resolve(workspace, String(v))])),
    resume: { reanchorAfterH: 6, reanchorRuns: 3, ...(raw.resume ?? {}) },
    queue: { refuseRecipes: false, ...(raw.queue ?? {}) },
    jobs: {
      box: false,
      asyncFinish: true,
      defaultWaitS: 120,
      maxWaitS: 3600,
      memoryMaxGB: "24G",
      scratchDir: path.join(home, ".cache", "loom-scratch"),
      minTmpFreeGiB: 8,
      ...(raw.jobs ?? {}),
      ...(raw.jobs?.scratchDir ? { scratchDir: ex(raw.jobs.scratchDir, path.join(home, ".cache", "loom-scratch")) } : {}),
      pollNudge: { enabled: true, turns: 2, ...(raw.jobs?.pollNudge ?? {}) },
      coalesce: { enabled: true, windowS: 60, ...(raw.jobs?.coalesce ?? {}) },
      // Under the test suite the host's memory never decides a job_start unless the test sets jobs.admission.
      admission: { ...DEFAULT_ADMISSION, ...(process.env.LOOM_DISTRO_TEST === "1" ? { enabled: false } : {}), ...(raw.jobs?.admission ?? {}) },
    },
    researchRounds: { enabled: false, everyH: 8, plateauTrials: 6, maxPerDay: 4, model: String(raw.piModel ?? ""), effort: "high", maxEntries: 3, knowledge: "KNOWLEDGE.md", autoGoalPct: 5, tell: true, feedback: true, timeoutS: 1800, ...(raw.researchRounds ?? {}), ...(sdEnabled ? { enabled: false } : {}) },
    keepWarm: { enabled: false, maxWaitMin: 3, maxWarms: 3, maxMissPct: 20, minWarms: 5, maxRunningWarms: 3, ...(raw.keepWarm ?? {}) },
    spill: { enabled: true, maxChars: 16_000, readMaxChars: 32_000, headChars: 6000, tailChars: 6000, errorLines: 40, ...(raw.spill ?? {}) },
    cost: { status: false, prices: {}, ...(raw.cost ?? {}) },
    gpuLocks: { enabled: false, share: false, maxWaitMin: 20, refuse: [], ...(raw.gpuLocks ?? {}) },
    claudeAgent: { autoCompactWindow: 200_000, ...(raw.claudeAgent ?? {}) },
    leases: { marginMin: 45, extendHours: 2, machines: [], ...(raw.leases ?? {}) },
    cli: { machines: {}, waitChunkS: 600, lockTimeoutMin: 240, ...(raw.cli ?? {}), ...(raw.cli?.fetchDir ? { fetchDir: ex(raw.cli.fetchDir, stateDir) } : {}) },
    boxRun: { maxQueuedPerLane: 2, shortS: 180, deepPreflight: true, lookAhead: true, ...(raw.boxRun ?? {}), screen: { enabled: false, barPct: 0, slackPct: 1, ...(raw.boxRun?.screen ?? {}) }, fill: { enabled: false, idleMin: 2, items: [], ...(raw.boxRun?.fill ?? {}) } },
    transfer: { delta: false, log: false, ...(raw.transfer ?? {}) },
    releaseTree: { enabled: false, copy: ["pub"], refuseGateFiles: true, ...(raw.releaseTree ?? {}) },
    finish: { dir: "bench/finish", ...(raw.finish ?? {}) },
    fastTrack: { enabled: false, minLowerPct: 1, floorMult: 3, ...(raw.fastTrack ?? {}) },
    transferCheck: { enabled: false, minPct: 90, ...(raw.transferCheck ?? {}) },
    options: { enabled: false, scan: [], ...(raw.options ?? {}) },
    closedDoors: { enabled: false, share: [], conditions: false, notes: true, ...(raw.closedDoors ?? {}) },
    leverRules: { roofHeadroomPct: 15, streak: 4, familyRejects: 3, familyWindowH: 24, aucWindowH: 48, ...(raw.leverRules ?? {}) },
    recipes: { enabled: true, ...(raw.recipes ?? {}) },
    submit: { foldMail: true, mailHoldMaxMin: 240, ...(raw.submit ?? {}), recipes: { ...(raw.submit?.recipes ?? {}) }, repo: raw.submit?.repo ? ex(raw.submit.repo, ".") : workspace },
    hfMessage: { rewrite: "off", ...(raw.hfMessage ?? {}) },
    autoRelease: { enabled: false, holdWhileTesting: false, minHours: 3, minGainPct: 1, target: "dev", ...(raw.autoRelease ?? {}), devtest: { inbox: "devtest/inbox", ...(raw.autoRelease?.devtest ?? {}) } },
    orchestrator: {
      enabled: false,
      model: String(raw.piModel ?? ""),
      effort: "high",
      events: ["question", "stalled", "stopped", "ready-for-release", "kept", "fix", "queue-empty", "champion-failed", "infra", "unpublishable", "release-failed", "released", "incident", "decision", "proposal", "research"],
      auditEveryH: 6,
      maxWakeupsPerHour: 4,
      playbook: "ORCHESTRATOR.md",
      timeoutS: 900,
      ...(raw.orchestrator ?? {}),
    },
    quality: {
      championCheck: false,
      gateControl: true,
      evidence: false,
      lint: false,
      concLint: false,
      exactKernels: DEFAULT_EXACT_KERNELS,
      twins: [],
      ...(raw.quality ?? {}),
      determinism: {
        enabled: false,
        arms: ["serial-diff", "dirty-server", "prefix-cache-off", "repeat-run"] as Array<"serial-diff" | "dirty-server" | "prefix-cache-off" | "repeat-run">,
        serialEnv: { INK_CMD_CONC: "0", MOE_CONCURRENT: "0" },
        ...(raw.quality?.determinism ?? {}),
      },
      cleanChoices: { enabled: false, ...(raw.quality?.cleanChoices ?? {}) },
      numericGate: { enabled: false, referenceEnv: {}, gpu: "local", blockMin: 15, tokenizer: "tok/tokenizer.json", ...(raw.quality?.numericGate ?? {}) },
    },
    opportunity: { draftDepth: 3, acceptanceGoal: 0.5, goalPct: 5, ...(raw.opportunity ?? {}) },
    ranker: { enabled: false, companion: "ranker", everyH: 3, minIntervalMin: 30, maxCandidates: 25, explore: 0.5, ...(raw.ranker ?? {}) },
    research: { enabled: true, companion: "planner", maxSearches: 5, ...(raw.research ?? {}) },
    stack: { triggerMdes: 2, dedupe: true, ...(raw.stack ?? {}) },
    prompt: { enabled: true, ...(raw.prompt ?? {}), ...(raw.prompt?.file ? { file: path.resolve(workspace, raw.prompt.file) } : {}) },
    supervise: {
      notifyOn: ["question", "stalled", "queue-empty", "kept", "fix", "ready-for-release", "overseer", "inputs"],
      reloadMaxDelayMin: 60,
      autoContinue: true,
      wakeMaxHoldMin: 120,
      maxIdleContinues: 2,
      keepFed: true,
      keepFedMachines: true,
      retryTransient: true,
      transientCompact: true,
      transientNewSession: true,
      profileFirst: true,
      longToolMin: 20,
      stallFactor: 2,
      stallNoProgressMin: 30,
      stallCeilingMin: 240,
      dialogAfterS: 30,
      blockStaleMin: 30,
      autoScout: false,
      scoutEveryMin: 120,
      scoutEveryH: 6,
      scoutCmd: 'node --disable-warning=ExperimentalWarning "{harness}/scripts/launch.mjs" scout',
      ...(raw.supervise ?? {}),
      overseer: { enabled: false, companion: "overseer", on: ["kept", "fix", "stalled", "plateau", "long-tool"], minIntervalMin: 20, ...(raw.supervise?.overseer ?? {}) },
      transientBackoff: { enabled: false, firstMin: 7, minMin: 5, maxMin: 10, ...(raw.supervise?.transientBackoff ?? {}) },
      neverPark: { enabled: true, backlog: true, backlogFile: "BACKLOG.md", hotspot: true, remeasure: false, ...(raw.supervise?.neverPark ?? {}) },
      stuck: { enabled: true, errorRepeats: 3, lookRepeats: 4, blockCycles: 3, blockWindowMin: 10, ...(raw.supervise?.stuck ?? {}) },
      digest: { jobOverdueMin: 30, jobOverdueFactor: 2, idleWakeMin: 2, idleMin: 15, toolMin: 15, wakeOn: "actionable", wakeEvents: [...DEFAULT_DIGEST_WAKE_EVENTS], verdictDirs: ["jobs", "results", "submit"], ...(raw.supervise?.digest ?? {}) },
    },
    // A local agent keeps its KV resident and pays a long prefill after any restart, so it compacts earlier.
    compaction: {
      enabled: true,
      ...(raw.agent?.location === "local"
        ? { softTokens: 60_000, hardTokens: 100_000, minTurnsBetween: 15, checkpointTimeoutTurns: 3, beforeWaitTokens: 0 }
        : { softTokens: 200_000, hardTokens: 350_000, minTurnsBetween: 25, checkpointTimeoutTurns: 3, beforeWaitTokens: 100_000 }),
      cacheTtlMin: 1.5,
      resumeIdle: true,
      checkpointResendTurns: 6,
      emergencyTokens: raw.agent?.location === "local" ? 120_000 : 640_000,
      ...(raw.compaction ?? {}),
    },
  };
}

/** `LOOM_DISTRO_AGENT=local|remote` (set by `loom-pi --agent`) overrides the file's agent location. */
function withEnv(raw: Record<string, any>): Record<string, any> {
  let out = raw;
  const loc = process.env.LOOM_DISTRO_AGENT;
  if (loc === "local" || loc === "remote") out = { ...out, agent: { ...(out.agent ?? {}), location: loc } };
  // `loom-pi --companion name=kind:model[:effort]` arrives as JSON in this variable and wins over the file.
  if (process.env.LOOM_DISTRO_COMPANIONS) {
    try {
      const extra = JSON.parse(process.env.LOOM_DISTRO_COMPANIONS) as Record<string, Record<string, unknown>>;
      const merged = { ...(out.companions ?? {}) };
      for (const [name, v] of Object.entries(extra)) merged[name] = { ...(merged[name] ?? {}), ...v };
      out = { ...out, companions: merged };
    } catch {
      // a malformed variable is ignored; the launcher validates before setting it
    }
  }
  return out;
}

/** devlab.lanes with every field filled in; paths (stateDir, handoff, kbenchDir) resolved by `path`. */
function devlabLanes(raw: unknown, resolve: (p: string) => string): Record<string, DevlabLaneCfg> {
  if (!isPlainObject(raw)) return {};
  const p = (v: unknown) => (typeof v === "string" && v ? resolve(v) : "");
  return Object.fromEntries(Object.entries(raw).map(([name, l]: [string, any]) => [name, {
    role: "primary", modelCard: "", pinModelCard: false, classes: [], tagDevice: false, evidenceLadder: false, closedDoors: [],
    maxPending: 0, maxKbenchPending: 0, labelRank: {}, decodeFloors: {}, kbenchConfirm: "",
    ...(l ?? {}),
    stateDir: p(l?.stateDir), handoff: p(l?.handoff), kbenchDir: p(l?.kbenchDir),
  }]));
}

/** The lane an item or run naming none belongs to: the first primary lane (undefined: none configured). */
export function defaultDevlabLane(lanes: Record<string, DevlabLaneCfg> | undefined): string | undefined {
  return Object.entries(lanes ?? {}).find(([, l]) => l.role === "primary")?.[0];
}

/** A lane's planner role; an unconfigured lane counts as primary. */
export function devlabLaneRole(lanes: Record<string, DevlabLaneCfg> | undefined, lane: string | undefined): DevlabLaneCfg["role"] {
  return (lane && lanes?.[lane]?.role) || "primary";
}

/** The default DevLab device: the first configured (undefined: none). */
export function defaultDevlabDevice(devices: DevlabConfig["devices"] | undefined): string | undefined {
  return Object.keys(devices ?? {})[0];
}

export function loadConfig(cwd: string, agentDir?: string): LoomConfig {
  for (const dir of [cwd, agentDir]) {
    if (!dir) continue;
    const file = path.join(dir, "loom-distro.json");
    let raw: Record<string, any>;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      continue; // try the next location
    }
    // A broken extends chain (a cycle, a missing parent) is refused, not silently replaced by defaults.
    if (raw?.extends !== undefined) raw = readConfigRaw(file);
    return resolveConfig(withEnv(raw), { cwd });
  }
  return resolveConfig(withEnv({}), { cwd });
}

const isPlainObject = (v: unknown): v is Record<string, any> => !!v && typeof v === "object" && !Array.isArray(v);

/** `over` on top of `base`: objects merge key by key, anything else (arrays, null, scalars) from `over` replaces. */
export function deepMerge(base: Record<string, any>, over: Record<string, any>): Record<string, any> {
  const out: Record<string, any> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  return out;
}

/**
 * A loom-distro.json with its `extends` chain applied: `"extends": "../loom-distro.json"` (a path relative to the file
 * that names it) puts the file on top of its parent, merged deep, the child winning, so a project's lanes share
 * piModel, thinking, compaction, locks, boxes and the rest from one file. Chains are allowed; a cycle or a missing or
 * unreadable parent throws. Relative paths inside an inherited file still resolve from the workspace that loads it.
 */
export function readConfigRaw(file: string, read: (f: string) => string = (f) => fs.readFileSync(f, "utf-8")): Record<string, any> {
  const chain: string[] = [];
  const load = (f: string): Record<string, any> => {
    const abs = path.resolve(f);
    if (chain.includes(abs)) throw new Error(`loom-distro.json: extends cycle ${[...chain, abs].join(" -> ")}`);
    chain.push(abs);
    let raw: any;
    try {
      raw = JSON.parse(read(abs));
    } catch (e) {
      throw new Error(chain.length > 1 ? `loom-distro.json: ${chain[chain.length - 2]} extends ${abs}, which cannot be read: ${(e as Error).message}` : `${abs}: ${(e as Error).message}`);
    }
    if (!isPlainObject(raw)) throw new Error(`${abs}: not a JSON object`);
    if (raw.extends === undefined) return raw;
    if (typeof raw.extends !== "string" || !raw.extends) throw new Error(`${abs}: "extends" must be a path to another loom-distro.json`);
    const { extends: parent, ...own } = raw;
    return deepMerge(load(path.resolve(path.dirname(abs), parent)), own);
  };
  return load(file);
}

/** The harness's own root directory ({harness} in command templates), e.g. for scripts/loom/perf_decode.py. */
export const HARNESS_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Fill `{name}` placeholders; an unknown placeholder is an error, not an empty string. */
/** Throw if `gpu` names a box marked `enabled: false` in loom-distro.json (hard lockout for retired/unleased boxes). */
export function assertGpuEnabled(cfg: Pick<LoomConfig, "boxes">, gpu: string | undefined): void {
  if (!gpu) return;
  const b = cfg.boxes.find((x) => x.name === gpu);
  if (b && !b.enabled) {
    throw new Error(`box ${gpu} is disabled (enabled: false) in loom-distro.json; refusing to lock or connect`);
  }
}

/**
 * The active GPU lock names (lib/gpulock.ts): gpuLocks.gpus (excluding disabled boxes), else local plus enabled boxes;
 * then gpuLocks.lockOnly (machines the harness cannot run on, only queue for).
 */
export function gpuNames(cfg: Pick<LoomConfig, "gpuLocks" | "boxes">): string[] {
  const disabled = new Set(cfg.boxes.filter((b) => !b.enabled).map((b) => b.name));
  const raw = cfg.gpuLocks.gpus?.length ? cfg.gpuLocks.gpus : ["local", ...cfg.boxes.map((b) => b.name)];
  return [...new Set([...raw, ...(cfg.gpuLocks.lockOnly ?? [])])].filter((name) => !disabled.has(name));
}

/** A box's declared devices (boxes[].devices), sorted, or undefined (one lock for the whole box). */
export function boxDevices(cfg: Pick<LoomConfig, "boxes">, gpu: string): string[] | undefined {
  const d = cfg.boxes.find((b) => b.name === gpu)?.devices;
  return d?.length ? [...new Set(d)].sort() : undefined;
}

/**
 * The devices a job's runner device (-d) takes on a box: [dev] when the box declares it; every device for "both",
 * "all" or none; undefined on a box without devices (the whole box). An unknown name is an error before any queue.
 */
export function lockDevices(cfg: Pick<LoomConfig, "boxes">, gpu: string, device?: string): string[] | undefined {
  const devs = boxDevices(cfg, gpu);
  if (!devs) return undefined;
  if (!device || device === "both" || device === "all") return devs;
  const want = [...new Set(device.split(/[+,]/).filter(Boolean))].sort();
  const bad = want.filter((d) => !devs.includes(d));
  if (bad.length) throw new Error(`box ${gpu} has no device ${bad.join(", ")}: its devices are ${devs.join(", ")} (or both)`);
  return want;
}

export function fillTemplate(template: string, vars: Record<string, string>, platform = process.platform): string {
  // Templates run in bash (Git Bash on Windows), where a backslash is an escape: give it C:/x/y, which Windows
  // programs accept too.
  const fix = (v: string) => (platform === "win32" ? v.replace(/\\/g, "/") : v);
  const all: Record<string, string> = Object.fromEntries(Object.entries({ harness: HARNESS_ROOT, ...vars }).map(([k, v]) => [k, fix(v)]));
  return template.replace(/\{(\w+)\}/g, (m, k) => {
    if (!(k in all)) {
      // ${VAR:-default} is shell syntax, not a placeholder: leave it to the shell.
      if (/^\w+$/.test(k) && template.includes("$" + m)) return m;
      throw new Error(`unknown placeholder {${k}} in command template`);
    }
    return all[k];
  });
}
