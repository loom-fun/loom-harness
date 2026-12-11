/**
 * The "boxjob" transport: a step on a box that has no runner of its own (no boxes[].safeRun). This is the body
 * box-job.mjs had (job_start box: NAME on such a box): wait until the box's trial runner has no trial there, hold the
 * box (lib/box.ts acquireBoxJobLocks; with gpuLocks.enabled also the GPU lock, per device when the step names one), run
 * the command there through box-exec.mjs (path mapping, shipping, a process group that dies with the connection),
 * release. As a transport it also checks the scripts the command runs before holding anything, treats exit 99 as the
 * box's halt (an incident), and records a box-runs.jsonl row with the run's phases.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { type LoomConfig, lockDevices } from "./config.ts";
import { acquireBoxJobLocks, findBox } from "./box.ts";
import { scriptChecks, scriptsOf } from "./boxrun.ts";
import { STAGES, type Stage, appendBoxRun, phaseMarkers } from "./boxruns.ts";
import { emitEvent } from "./events.ts";
import { readState } from "./state.ts";
import { describeExit } from "./boxrun.ts";
import { type SpawnFn, type StepRequest, type StepResult, type Transport, registerTransport, spawnCollect, tailOf } from "./transport.ts";
import { stepDir } from "./transport-saferun.ts";

const EXEC = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "scripts", "box-exec.mjs");

/** The argv that runs a command on a box through box-exec.mjs. */
export const boxExecArgv = (workspace: string, box: string, cmd: string): [string, string[]] => [process.execPath, ["--disable-warning=ExperimentalWarning", EXEC, workspace, box, cmd]];

/**
 * Hold a box for one job: its trial runner idle there, the box hold, and with gpuLocks.enabled the GPU lock (the
 * device's, `box:dev`, when one is named; the whole box otherwise, as box-job always did).
 */
export function holdBox(cfg: LoomConfig, box: string, o: { who: string; purpose: string; priority: "release" | "trial" | "quality" | "replay" | "other"; device?: string; pollMs?: number; sleep?: (ms: number) => Promise<void>; log?: (m: string) => void }) {
  findBox(cfg, box);
  const devices = o.device ? lockDevices(cfg, box, o.device) : undefined;
  const lockName = devices ? `${box}:${devices.join("+")}` : box;
  return acquireBoxJobLocks({
    stateDir: cfg.stateDir,
    box,
    pid: process.pid,
    reason: `box job (pid ${process.pid})`,
    gpuLocksEnabled: Boolean(cfg.gpuLocks.enabled),
    readTrial: () => readState(cfg.stateDir).boxes?.[box]?.trial,
    pollMs: o.pollMs ?? 15_000,
    ...(o.sleep ? { sleep: o.sleep } : {}),
    log: o.log ?? (() => {}),
    acquireGpu: async () => {
      const { acquire } = await import("./gpulock.ts");
      return acquire(
        cfg.stateDir,
        lockName,
        { who: o.who, purpose: o.purpose.slice(0, 120), priority: o.priority, timing: true },
        { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (why) => o.log?.(`waiting for GPU ${lockName}: ${why}`) },
      );
    },
  }).then((h) => ({ ...h, devices }));
}

export const boxjob: Transport = {
  name: "boxjob",
  async run(cfg: LoomConfig, req: StepRequest, deps = {}): Promise<StepResult> {
    const spawn: SpawnFn = deps.spawn ?? spawnCollect;
    const say = (m: string) => deps.out?.(`[box-job ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
    const phases: Record<string, string> = {};
    const stamp = (k: string) => (phases[k] = new Date((deps.now ?? Date.now)()).toISOString());
    const span = (a: string, b: string) => (phases[a] && phases[b] ? Math.max(0, Math.round((Date.parse(phases[b]) - Date.parse(phases[a])) / 1000)) : 0);
    let log = "";
    let devices: string[] | undefined;
    const end = (rc: number, extra = ""): StepResult => {
      const own = phaseMarkers(log);
      Object.assign(phases, own.phases);
      appendBoxRun(cfg.stateDir, {
        ts: new Date().toISOString(), tag: req.tag, box: req.box, ...(devices ? { devices } : {}), who: req.who, ...(req.lever ? { lever: req.lever } : {}),
        stage: (STAGES as readonly string[]).includes(req.stage) ? (req.stage as Stage) : "other", priority: req.priority ?? "trial", exit: rc, verdict: describeExit(rc), phases, ...(own.marked.length ? { marked: own.marked } : {}),
        waitS: span("queued", "acquired"), gpuS: span("acquired", "released"),
      });
      const line = `${req.tag}: ${describeExit(rc)}${extra}\n`;
      log += line;
      deps.out?.(line);
      const dir = stepDir(cfg, req);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "step.log"), log);
      return { rc, tail: tailOf(log), files: {}, phases, waitS: span("queued", "acquired"), holdS: span("acquired", "released") };
    };
    // 1. The scripts it runs exist on the box and parse, before anything is held (box-exec maps their paths).
    const scripts = scriptsOf(req.cmd);
    if (scripts.length) {
      const pre = await spawn(...boxExecArgv(cfg.workspace, req.box, [...scriptChecks(scripts), `echo "preflight: ok"`].join("; ")), { timeoutMs: 10 * 60_000 });
      log += pre.stdout + pre.stderr;
      if (pre.code !== 0) return end(pre.code);
    }
    // 2. Hold the box (and its GPU lock), 3. run, 4. release.
    stamp("queued");
    let hold: Awaited<ReturnType<typeof holdBox>>;
    try {
      hold = await holdBox(cfg, req.box, { who: req.who, purpose: req.cmd, priority: req.priority ?? "trial", device: req.device, ...(deps.sleep ? { sleep: deps.sleep } : {}), pollMs: process.env.LOOM_DISTRO_TEST ? 50 : 15_000, log: say });
    } catch (e) {
      log += `${(e as Error).message}\n`;
      return end(2);
    }
    devices = hold.devices;
    stamp("acquired");
    say(`holding box ${req.box}; running there`);
    let r: { code: number; stdout: string; stderr: string };
    try {
      r = await spawn(...boxExecArgv(cfg.workspace, req.box, req.cmd), { ...(req.timeoutS ? { timeoutMs: req.timeoutS * 1000 } : {}), onData: (s) => deps.out?.(s) });
    } finally {
      hold.release();
      stamp("released");
    }
    log += r.stdout + r.stderr;
    if (r.code === 99) {
      emitEvent(cfg, "incident", `${req.tag} halted ${req.box} (exit 99); a person checks the box before more work goes there`, { box: req.box, tag: req.tag });
      return end(99, "; an incident was raised");
    }
    return end(r.code);
  },
};

registerTransport(boxjob);
