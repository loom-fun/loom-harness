/**
 * Background jobs: start a long command, get control back, and be told when it
 * finishes. Replaces `for i in $(seq 1 25); pgrep ...` polling loops and 10-minute
 * foreground timeouts (129 bash calls over a minute = 7.6 h of waiting in one session).
 */

import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { HARNESS_ROOT, type LoomConfig, loadConfig } from "../lib/config.ts";
import { idleMachines } from "../lib/runnerfair.ts";
import { JobStore, checkTmpSpace, formatJob, jobEta, selectJobsForStatus } from "../lib/jobs.ts";
import { gpuRunCommand } from "../lib/gpulock.ts";
import { gate, traceEmit } from "../lib/shared.ts";
import * as path from "node:path";
import { withFeature } from "../lib/features.ts";
import { PollWatch } from "../lib/polling.ts";
import { JobCoalescer, formatStillRunning, type JobMessage } from "../lib/jobcoalesce.ts";
import { FINISH_JOB } from "../lib/status.ts";
import { PROFILE_JOB_PREFIX } from "../lib/recipeprofile.ts";
import { RELEASE_JOB_PREFIX } from "../lib/releaserecipe.ts";
import { inFlight } from "../lib/queue.ts";
import { track as findTrack, tracks, workerJobs } from "../lib/tracks.ts";
import { runTag } from "../lib/boxrun.ts";
import { FILL_PREFIX, FillWatch, fillTick } from "../lib/boxfill.ts";
import { workspaceTag } from "../lib/lockroot.ts";
import { StringEnum } from "@earendil-works/pi-ai";
import * as fs from "node:fs";
import { admitLocalJob, pruneScratch } from "../lib/admission.ts";
import { emitEvent } from "../lib/events.ts";

const text = (t: string, details: unknown = {}) => ({ content: [{ type: "text" as const, text: t }], details });

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("jobs", piBase);
  let store: JobStore;
  let cfg: LoomConfig;
  let idleRemindedAt = 0;
  /** jobs.admission: the scratch prune at most hourly, an infra event for refusals at most every 10 min. */
  let prunedAt = 0;
  let refusedEventAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let watch: PollWatch | undefined;
  let coalescer = new JobCoalescer(0);
  const fillWatch = new FillWatch();
  let fillCheckedAt = 0;
  /** The worker's own jobs still running (not the harness's runners, supervisor jobs or autonomous release), its tracks' too. */
  /**
   * What else runs, on every job message: a woken agent asked job_status for it next (2,008 turns of only job_status,
   * 2026-12-06..10).
   */
  const stillRunning = (): string =>
    formatStillRunning([...workerJobs(store), ...tracks(cfg).flatMap((t) => workerJobs(new JobStore(path.join(t.cfg.stateDir, "jobs"))).map((j) => ({ ...j, name: `${t.name}/${j.name}` })))], Date.now());
  const workerJobsRunning = () => workerJobs(store).length + tracks(cfg).reduce((n, t) => n + workerJobs(new JobStore(path.join(t.cfg.stateDir, "jobs"))).length, 0);
  /** Where a job lives: the main's own store and workspace, or a track's (lib/tracks.ts). */
  const at = (name: string | undefined) => {
    const t = findTrack(cfg, name);
    return t ? { store: new JobStore(path.join(t.cfg.stateDir, "jobs"), Date.now, cfg.jobs.memoryMaxGB), cwd: t.dir, label: `[track ${t.name}] `, track: t.name } : { store, cwd: undefined, label: "", track: undefined };
  };
  const TRACK = Type.Optional(Type.String({ description: "A track of this main (tracks in loom-distro.json): run or look in that lane's workspace and job store; omit for this workspace" }));

  // The polling detector (jobs.pollNudge): turns of only status checks while something runs.
  pi.on("turn_start", () => watch?.turnStart());
  pi.on("tool_execution_start", (e: any) => {
    if (!e.parentToolCallId) watch?.tool(e.toolName, e.args);
  });
  pi.on("turn_end", () => {
    if (!watch) return;
    const waiting = [
      ...store.list().filter((j) => j.state === "running" && !j.name.startsWith("loom-trials") && !j.name.startsWith("supervise-") && !j.name.startsWith("autorelease-") && !j.name.startsWith(FILL_PREFIX)).map((j) => `job ${j.name}`),
      ...inFlight(cfg.stateDir).map((i) => `trial ${i.frozen.trial}`),
      // A main's tracks run their jobs in the lanes' stores: without them a main polling a lane's job was never told.
      ...tracks(cfg).flatMap((t) => workerJobs(new JobStore(path.join(t.cfg.stateDir, "jobs"))).map((j) => `job ${t.name}/${j.name}`)),
    ];
    const msg = watch.turnEnd(waiting);
    if (!msg) return;
    traceEmit("poll_nudge", { waiting });
    pi.sendMessage({ customType: "loom-poll", content: msg, display: true }, { deliverAs: "steer" });
  });

  pi.on("session_start", (_e, ctx) => {
    cfg = loadConfig(ctx.cwd);
    store = new JobStore(path.join(cfg.stateDir, "jobs"), Date.now, cfg.jobs.memoryMaxGB);
    watch = cfg.jobs.pollNudge.enabled ? new PollWatch(cfg.jobs.pollNudge.turns, cfg.boxes.map((b) => b.name)) : undefined;
    coalescer = new JobCoalescer(cfg.jobs.coalesce.enabled ? cfg.jobs.coalesce.windowS : 0);
    clearInterval(timer);
    timer = setInterval(() => {
      for (const s of store.list()) if (s.state !== "running") gate.open(`job:${s.name}`);
      const finished: JobMessage[] = [];
      const sources = [{ st: store, label: "" }, ...tracks(cfg).map((t) => ({ st: new JobStore(path.join(t.cfg.stateDir, "jobs")), label: `[track ${t.name}] ` }))];
      for (const { st: src, label } of sources)
      for (const s of src.takeFinished()) {
        traceEmit("job_end", { name: s.name, state: s.state, exitCode: s.exitCode, seconds: s.seconds });
        if (s.name.startsWith("loom-trials") && s.state === "done") continue; // each trial's result is delivered on its own
        if (s.name.startsWith("supervise-")) continue; // the supervisor's own scouts and overseer report through events
        if (s.name.startsWith("autorelease-")) continue; // the autonomous release reports through events; the worker is not asked
        if (s.name.startsWith("loom-champion-check")) continue; // reports through state and a champion-failed event
        if (s.name.startsWith(FILL_PREFIX)) continue; // background fill: its row is in box-runs.jsonl, the worker is not woken
        // A companion's answer is the head of the log; a failure carries its error.
        // loom_finish's job ends with its whole summary (every stage, the first failure's detail): a longer tail.
        const body = s.name.startsWith("companion-") ? src.head(s.name, 3800) : src.tail(s.name, s.name.startsWith(PROFILE_JOB_PREFIX) || s.name.startsWith(RELEASE_JOB_PREFIX) ? 4600 : s.name === FINISH_JOB || s.cmd.includes("box-run.mjs") ? 3000 : 800);
        finished.push({ name: s.name, state: s.state, exitCode: s.exitCode, gpu: s.gpu, cmd: s.cmd, customType: s.name.startsWith("companion-") ? "loom-companion" : "loom-job", content: label + (s.name.startsWith("companion-") ? (s.state === "done" ? body : `Companion job ${s.name} ${s.state}: ${body}`) : `Job finished: ${formatJob(s)}\n${body}`) });
      }
      // boxRun.fill: an idle box's queue gets the next fill item (lib/boxfill.ts), checked every 30 s.
      if (cfg.boxRun.fill.enabled && Date.now() - fillCheckedAt >= 30_000) {
        fillCheckedAt = Date.now();
        try {
          for (const n of fillTick(cfg, fillWatch, (name, cmd) => store.start({ name, cmd, cwd: cfg.workspace, memoryMax: cfg.jobs.memoryMaxGB, systemdRun: true, gpu: true }), (pre) => store.list().some((j) => j.state === "running" && j.name.startsWith(pre))))
            traceEmit("box_fill", { name: n });
        } catch (e) {
          traceEmit("box_fill_error", { error: String((e as Error).message).slice(0, 300) });
        }
      }
      // One wake-up for clean CPU-job completions that land close together (jobs.coalesce); urgent ones go at once.
      for (const m of coalescer.step(Date.now(), finished, workerJobsRunning())) {
        if (m.name.includes(", ")) traceEmit("job_coalesced", { names: m.name });
        pi.sendMessage({ customType: m.customType, content: m.content + stillRunning(), display: true }, { deliverAs: "followUp", triggerTurn: true });
      }
    }, 5000);
    timer.unref();
  });

  pi.on("session_shutdown", () => {
    clearInterval(timer);
    gate.openAll();
  });

  pi.registerTool({
    name: "job_start",
    label: "Job start",
    description:
      "Run a long command in the background (own process group, output to a log). Returns immediately; you are told when it finishes, so do not poll with sleep loops. Use for anything over a minute. Jobs are stopped only by job_stop.",
    parameters: Type.Object({
      name: Type.String({ description: "Short unique name, [A-Za-z0-9._-]" }),
      cmd: Type.String({ description: "Shell command" }),
      memMaxGiB: Type.Optional(Type.Number({ description: "Memory cap in GiB (systemd scope when available)" })),
      gpu: Type.Optional(Type.Boolean({ description: "True if the job uses the GPU (benchmark, serve, gates). With a local agent model, your next request is held until the job ends so your own generation cannot spoil the measurement." })),
      box: Type.Optional(Type.String({ description: "Run the command on this configured box (e.g. rig2) instead of here: it waits for the box's trial runner, holds the box while it runs, and you are told when it ends. Use it instead of starting remote jobs by hand and polling their logs." })),
      track: TRACK,
      device: Type.Optional(Type.String({ description: "Box GPU work through the box's own runner (safeRun): which device(s), e.g. r9700, igpu or both (the runner's -d)" })),
      timeoutS: Type.Optional(Type.Number({ description: "Box GPU work through the box's own runner: its time limit in seconds (the runner's -t)" })),
      dryRun: Type.Optional(Type.Boolean({ description: "Box GPU work: run the command with the box's dry-run variable first (CPU only, GPUs hidden, no queue) and stop if it fails; for scripts that honor it" })),
      results: Type.Optional(Type.Array(Type.String(), { description: "Box GPU work: result files on the box (globs) to read when the run ends; their table (as loom_results) closes the job's message, e.g. the A/B legs of a gate" })),
      keys: Type.Optional(Type.String({ description: "With results: regex for the rows to show" })),
      screen: Type.Optional(Type.String({ description: "Box GPU work: a short paired perf screen (1-2 A/B pairs) to run first under the same queue turn; it prints one line per pair `LOOM_SCREEN METRIC=DELTA_PCT ...` (positive is better) and, when no metric can reach the keep bar, the full run is not started (exit 8). It only rejects: a pass keeps nothing. Needs boxRun.screen" })),
      lever: Type.Optional(Type.String({ description: "Box GPU work: the lever (idea) this run measures, as you name it in loom_note kind lever; recorded with the run's stage, GPU and wait time in box-runs.jsonl" })),
      stage: Type.Optional(StringEnum(["screen", "gate", "guard", "profile", "release", "other"] as const, { description: "Box GPU work: what the run is, for the record (default other)" })),
      priority: Type.Optional(StringEnum(["release", "trial", "quality", "replay", "other"] as const, { description: "Box GPU work: its place in the box's queue (release > trial > quality > replay > other, then first come); loom-pi gpu status BOX shows the queue" })),
    }),
    async execute(_id, p: any, _s, _u, ctx: any) {
      let w: ReturnType<typeof at>;
      try {
        w = at(p.track);
      } catch (e) {
        return text(String((e as Error).message), { status: "refused" });
      }
      let cmd = p.cmd;
      let next = "";
      if (p.box) {
        if (!cfg?.jobs.box) return text(`box jobs are off (jobs.box in loom-distro.json); nothing was started`, { status: "refused" });
        const box = cfg.boxes.find((b) => b.name === p.box && b.enabled);
        if (!box) return text(`no enabled box named ${p.box}; configured: ${cfg.boxes.map((b) => b.name).join(", ") || "none"}`, { status: "refused" });
        const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
        if (box.safeRun) {
          // The box's own runner (lib/boxrun.ts): preflight, the box's queue, a detached run, the wait, a fault report.
          const dir = path.join(cfg.stateDir, "box-run");
          fs.mkdirSync(dir, { recursive: true });
          const tag = runTag(workspaceTag(w.cwd ?? cfg.workspace), p.name, Date.now().toString(36));
          const reqFile = path.join(dir, `${tag}.json`);
          fs.writeFileSync(reqFile, JSON.stringify({ tag, cmd: p.cmd, priority: p.priority ?? "other", device: p.device, timeoutS: p.timeoutS, memMax: p.memMaxGiB ? `${p.memMaxGiB}G` : undefined, dryRun: !!p.dryRun, results: p.results, keys: p.keys, lever: p.lever, stage: p.stage, ...(p.screen ? { screen: { cmd: p.screen } } : {}), jobMeta: path.join(w.store.dir, `${p.name}.meta`), log: path.join(w.store.dir, `${p.name}.log`), who: `${workspaceTag(cfg.workspace)}${w.track ? `/${w.track}` : ""}` }));
          cmd = `node --disable-warning=ExperimentalWarning ${sq(path.join(HARNESS_ROOT, "scripts", "box-run.mjs"))} ${sq(cfg.workspace)} ${sq(p.box)} ${sq(reqFile)}`;
          // boxRun.lookAhead: the GPU is busy with this one; the agent's turnaround after it is what idles it next.
          if (cfg.boxRun.lookAhead)
            next = `\nLook ahead: while it runs, prepare your next candidate now (edit, build, package, dry run, on this machine: never build on ${p.box} while it measures) and queue it with job_start box: ${p.box} right away, so it starts when this one ends instead of after your next turn${cfg.boxRun.maxQueuedPerLane > 0 ? ` (at most ${cfg.boxRun.maxQueuedPerLane} queued per lane)` : ""}. If this run's result changes the plan, job_stop the queued one.`;
        } else cmd = `node --disable-warning=ExperimentalWarning ${sq(path.join(HARNESS_ROOT, "scripts", "box-job.mjs"))} ${sq(cfg.workspace)} ${sq(p.box)} ${sq(p.cmd)}`;
      }
      // Local disk-space guard: refuse to start local jobs when /tmp tmpfs has < minTmpFreeGiB free (default 8 GiB),
      // and export disk-backed scratchDir as TMPDIR / LOOM_SCRATCH_DIR so packages/microbenches stay off /tmp tmpfs.
      let tmpWarn = "";
      if (!p.box && cfg) {
        if (Date.now() - prunedAt >= 3_600_000) {
          prunedAt = Date.now();
          const gone = pruneScratch(path.join(cfg.workspace, ".loom-distro", "tmp"), cfg.jobs.admission.pruneTmpH);
          if (gone.length) traceEmit("scratch_pruned", { count: gone.length, entries: gone.slice(0, 20) });
        }
        const adm = admitLocalJob(cfg.jobs.admission);
        if (!adm.ok) {
          if (Date.now() - refusedEventAt >= 600_000) {
            refusedEventAt = Date.now();
            emitEvent(cfg, "infra", `local job ${p.name} refused: ${adm.error}`, { memAvailableGiB: adm.memAvailableGiB, tmpUsedPct: adm.tmpUsedPct });
          }
          return text(`refused to start local job ${p.name}: ${adm.error}`, { status: "refused", memAvailableGiB: adm.memAvailableGiB, tmpUsedPct: adm.tmpUsedPct });
        }
      }
      if (!p.box) {
        const chk = checkTmpSpace({ minFreeGiB: cfg?.jobs.minTmpFreeGiB ?? 8 });
        if (!chk.ok) return text(`refused to start local job ${p.name}: ${chk.error}`, { status: "refused", tmpFreeGiB: chk.freeGiB });
        if (chk.warn) tmpWarn = `\n${chk.warn}`;
      }
      // One lock per GPU (gpuLocks.enabled): a local GPU job waits its turn behind trials and other GPU users.
      const locked = !!(p.gpu && !p.box && cfg?.gpuLocks.enabled);
      if (locked) cmd = gpuRunCommand(HARNESS_ROOT, "local", { purpose: `job ${p.name}`, who: "worker job" }, cmd);
      const m = w.store.start({ name: p.name, cmd, cwd: w.cwd ?? ctx.cwd, memMaxGiB: p.memMaxGiB, memoryMax: cfg?.jobs.memoryMaxGB, systemdRun: true, gpu: !!(p.gpu || p.box), scratchDir: p.box ? undefined : cfg?.jobs.scratchDir });
      traceEmit("job_start", { name: p.name, cmd: p.cmd.slice(0, 300), pid: m.pid, gpu: !!p.gpu, box: p.box, ...(w.track ? { track: w.track } : {}) });
      // The local agent's requests are held for a GPU job on this machine only.
      if (p.gpu && !p.box) gate.close(`job:${p.name}`, `GPU job ${p.name} running`);
      return text(`${w.label}started ${p.name} (pid ${m.pid})${p.box ? ` on box ${p.box} (it waits for the box's trial runner, then holds the box)` : ""}${locked ? " (it waits for the local GPU lock: trials and earlier GPU work go first)" : ""}; log: job_tail ${p.name}; you are told when it ends${p.gpu && !p.box ? "; your next request is held until it finishes (local agent)" : ""}${tmpWarn}${next}`);
    },
  });

  pi.registerTool({
    name: "job_status",
    label: "Job status",
    description:
      "Status of one job (with its log tail) or, with no name, of all jobs. With a name it waits for the job by default (jobs.defaultWaitS); any wait returns early with a reminder when a machine is idle with nothing queued for it, so submit trials before you wait. With name and wait (seconds, up to jobs.maxWaitS, default 3600), it waits until that job ends instead of answering at once; it returns early when anything else needs you (a trial result, a message, another job ending). Prefer waiting once over polling.",
    parameters: Type.Object({ name: Type.Optional(Type.String()), lines: Type.Optional(Type.Number()), wait: Type.Optional(Type.Number({ description: "Seconds to wait for the job to end (max jobs.maxWaitS, default 3600); returns early when something else needs you" })), track: TRACK }),
    async execute(_id, p: any, signal: AbortSignal | undefined, _u: unknown, ctx: any) {
      let w: ReturnType<typeof at>;
      try {
        w = at(p.track);
      } catch (e) {
        return text(String((e as Error).message));
      }
      const store = w.store;
      if (p.name) {
        let s = store.status(p.name);
        if (!s) return text(`no job named ${p.name}`);
        // A blocking wait instead of a poll per turn: it ends when the job does, or as soon as anything else is
        // waiting for the worker (a trial result, a keep-fed nudge, a user message, another job's end), so it never
        // delays a GPU hand-off.
        // jobs.defaultWaitS: a named status waits for the job unless the agent passed wait (0: answer at once).
        const waitS = p.wait === undefined ? (cfg?.jobs.defaultWaitS ?? 0) : Number(p.wait) || 0;
        const until = Date.now() + Math.min(cfg?.jobs.maxWaitS ?? 900, Math.max(0, waitS)) * 1000;
        let early: string | undefined;
        while (s?.state === "running" && Date.now() < until && !signal?.aborted) {
          if (ctx?.hasPendingMessages?.()) {
            early = "a message is waiting for you";
            break;
          }
          // GPUs idle while the agent waits on a job: say so (at most every 10 min) instead of waiting.
          if (cfg && Date.now() - idleRemindedAt >= 10 * 60_000) {
            const m = idleMachines(cfg);
            const why = m.idle.length ? `${m.idle.join(", ")} idle, nothing queued: submit before waiting` : m.inFlight < m.machines ? `${m.inFlight} trial(s) in flight for ${m.machines} machines: submit before waiting` : undefined;
            if (why) {
              idleRemindedAt = Date.now();
              early = why;
              break;
            }
          }
          await new Promise((r) => setTimeout(r, 2000));
          s = store.status(p.name);
        }
        if (!s) return text(`no job named ${p.name}`);
        if (early) return text(`${formatJob(s)} (stopped waiting: ${early})\n${store.tail(p.name, 1500)}`);
        // Seen here: no separate "Job finished" message (and wake-up) for it later.
        if (s.state !== "running") store.markAnnounced(p.name);
        const eta = s.state === "running" ? `\n${jobEta(store.dir, store.list(), s)}` : "";
        return text(`${formatJob(s)}${eta}\n${store.tail(p.name, 1500)}`);
      }
      // No name: this store's jobs, and with no track named, every track's running jobs as well.
      const all = store.list();
      const { shown, omittedFinished } = selectJobsForStatus(all, 15);
      const lines = shown.map((j) => w.label + formatJob(j));
      // A clean end the agent sees listed here needs no message of its own later (a failure still brings its log).
      for (const j of shown) if (j.state === "done" && (j.exitCode ?? 0) === 0) store.markAnnounced(j.name);
      if (omittedFinished > 0) lines.push(`(${omittedFinished} older finished job${omittedFinished === 1 ? "" : "s"} omitted)`);
      if (!w.track) for (const t of tracks(cfg)) for (const j of workerJobs(new JobStore(path.join(t.cfg.stateDir, "jobs")))) lines.push(`[track ${t.name}] ${formatJob(j)}`);
      return text(lines.length ? lines.join("\n") : "no jobs");
    },
  });

  pi.registerTool({
    name: "job_stop",
    label: "Job stop",
    description: "Stop a job you started (its whole process group). Never use pkill.",
    parameters: Type.Object({ name: Type.String(), track: TRACK }),
    async execute(_id, p: any) {
      let w: ReturnType<typeof at>;
      try {
        w = at(p.track);
      } catch (e) {
        return text(String((e as Error).message));
      }
      const stopped = await w.store.stop(p.name);
      // The agent stopped it: no "Job finished" message (and wake-up) to tell it so.
      w.store.markAnnounced(p.name);
      gate.open(`job:${p.name}`);
      return text(stopped ? `stopped ${p.name}` : `${p.name} is not running`);
    },
  });
}
