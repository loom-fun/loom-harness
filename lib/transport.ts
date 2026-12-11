/**
 * How a recipe step reaches a machine (docs/submit.md). loom_submit runs every step of a recipe as one StepRequest
 * through the transport its box uses:
 *   - "safeRun": a box with a safeRun entry, box-run's per-device lock, preflight, detached run, HALT;
 *   - "boxjob": a box without safeRun, box-job's hold of the box and box-exec over ssh;
 *   - "local": this machine, no ssh, under the local GPU lock;
 *   - "cli": a machine driven by an external command-line tool (ship, job, wait, fetch from config), queued on a
 *     lock-only GPU lock.
 * A transport never decides what a result means; lib/submitclass.ts classifies the StepResult.
 */

export type TransportName = "safeRun" | "boxjob" | "local" | "cli";

export interface StepRequest {
  /** The box (boxes[].name, a gpuLocks.lockOnly machine for "cli", or "local"). */
  box: string;
  /** The device on the box (boxes[].devices), when the step uses one GPU of several. */
  device?: string;
  /** The command, placeholders already filled. */
  cmd: string;
  /** Job tag: unique per step (e.g. t12-bench-look1). */
  tag: string;
  /** Step kind, recorded in box-runs.jsonl: stage, build, screen, bench, gate, profile, check. */
  stage: string;
  lever?: string;
  /** Who asks (the lane's workspace tag). */
  who: string;
  priority?: "trial" | "quality" | "replay" | "other";
  timeoutS?: number;
  /** Files on the box to bring back next to the step's log (relative to the run directory or absolute). */
  results?: string[];
  /** Whether this step is a timed measurement (others wait off the box while it runs). */
  timing?: boolean;
}

export interface StepResult {
  /** Exit code of the command; transports map their own failures onto box-run's codes (lib/boxrun.ts describeExit). */
  rc: number;
  /** The log tail (at most about 16k chars). */
  tail: string;
  /** Local copies of `results`, by the name asked for. */
  files: Record<string, string>;
  /** Phase times (ISO): queued, acquired, started, ended, released, and any LOOM_PHASE markers. */
  phases: Record<string, string>;
  /** Seconds waited for the lock, and held. */
  waitS: number;
  holdS: number;
}

export interface TransportDeps {
  /** Injected for tests: runs a process and returns its exit code and output. */
  spawn?: (cmd: string, args: string[], opts?: { input?: string; timeoutMs?: number }) => Promise<{ code: number; stdout: string; stderr: string }>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Transport {
  name: TransportName;
  run(cfg: any, req: StepRequest, deps?: TransportDeps): Promise<StepResult>;
}

const registry = new Map<TransportName, Transport>();

export function registerTransport(t: Transport): void {
  registry.set(t.name, t);
}

export function getTransport(name: TransportName): Transport {
  const t = registry.get(name);
  if (!t) throw new Error(`no transport ${name} registered`);
  return t;
}
