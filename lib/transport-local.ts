/**
 * The "local" transport: a step on this machine, no ssh. A timed step (bench, screen, gate, profile) runs under the
 * local GPU lock (lib/gpulock.ts, name "local", per device when the step names one), so a workstation with one GPU
 * needs no boxes at all. Exit 99 is the machine's halt (an incident, never retried). The step's LOOM_PHASE markers and
 * a row in box-runs.jsonl (box "local") are recorded like a box's.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { describeExit } from "./boxrun.ts";
import { STAGES, type Stage, appendBoxRun, phaseMarkers } from "./boxruns.ts";
import { emitEvent } from "./events.ts";
import { workspaceTag } from "./lockroot.ts";
import { shell } from "./platform.ts";
import { type StepRequest, type StepResult, type Transport, registerTransport, spawnCollect, tailOf } from "./transport.ts";
import { stepDir } from "./transport-saferun.ts";

/** Steps that load the GPU and are timed or judged: they hold the local GPU lock. */
const GPU_STEPS = new Set(["screen", "bench", "gate", "profile"]);

export const local: Transport = {
  name: "local",
  async run(cfg: LoomConfig, req: StepRequest, deps = {}): Promise<StepResult> {
    const spawn = deps.spawn ?? spawnCollect;
    const now = deps.now ?? Date.now;
    const phases: Record<string, string> = {};
    const stamp = (k: string) => (phases[k] = new Date(now()).toISOString());
    const span = (a: string, b: string) => (phases[a] && phases[b] ? Math.max(0, Math.round((Date.parse(phases[b]) - Date.parse(phases[a])) / 1000)) : 0);
    const gpu = req.timing ?? GPU_STEPS.has(req.stage);
    const lockName = req.device ? `local:${req.device}` : "local";
    let lock: { release: () => boolean } | undefined;
    if (gpu) {
      stamp("queued");
      const { acquire } = await import("./gpulock.ts");
      lock = await acquire(
        cfg.stateDir,
        lockName,
        { who: req.who, purpose: req.cmd.slice(0, 120), priority: req.priority ?? "trial", timing: true, ws: workspaceTag(cfg.workspace) },
        { maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: process.env.LOOM_DISTRO_TEST ? 50 : 5000, ...(deps.sleep ? { sleep: deps.sleep } : {}), onWait: (why) => deps.out?.(`waiting for GPU ${lockName}: ${why}\n`) },
      );
      stamp("acquired");
    }
    let r: { code: number; stdout: string; stderr: string };
    try {
      r = await spawn(...shell(req.cmd), { cwd: cfg.workspace, ...(req.timeoutS ? { timeoutMs: req.timeoutS * 1000 } : {}), onData: (s) => deps.out?.(s) });
    } finally {
      if (lock) {
        lock.release();
        stamp("released");
      }
    }
    let log = r.stdout + r.stderr;
    const own = phaseMarkers(log);
    Object.assign(phases, own.phases);
    if (r.code === 99) emitEvent(cfg, "incident", `${req.tag} halted this machine (exit 99); a person checks it before more GPU work runs here`, { box: "local", tag: req.tag });
    appendBoxRun(cfg.stateDir, {
      ts: new Date(now()).toISOString(), tag: req.tag, box: "local", ...(req.device ? { devices: [req.device] } : {}), who: req.who, ...(req.lever ? { lever: req.lever } : {}),
      stage: (STAGES as readonly string[]).includes(req.stage) ? (req.stage as Stage) : "other", priority: req.priority ?? "trial", exit: r.code, verdict: describeExit(r.code), phases, ...(own.marked.length ? { marked: own.marked } : {}),
      waitS: span("queued", "acquired"), gpuS: span("acquired", "released"),
    });
    log += `${req.tag}: ${describeExit(r.code)}\n`;
    const dir = stepDir(cfg, req);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "step.log"), log);
    const files: Record<string, string> = {};
    for (const f of req.results ?? []) {
      const p = path.resolve(cfg.workspace, f);
      if (fs.existsSync(p)) files[f] = p;
    }
    return { rc: r.code, tail: tailOf(log), files, phases, waitS: span("queued", "acquired"), holdS: span("acquired", "released") };
  },
};

registerTransport(local);
