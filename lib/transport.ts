/**
 * How a recipe step reaches a machine (docs/submit.md). loom_submit runs every step of a recipe as one StepRequest
 * through a transport. Transports are mechanisms, not machines; which one a recipe uses comes from config:
 *   - "local": this machine, no ssh, under the local GPU lock (one workstation GPU needs nothing else);
 *   - "safeRun": a box with a `boxes[].safeRun` runner: box-run's per-device lock, preflight, detached run, HALT
 *     (lib/transport-saferun.ts; scripts/box-run.mjs is a thin wrapper of it);
 *   - "boxjob": a box without its own runner: box-job's hold of the box and box-exec over ssh
 *     (lib/transport-boxjob.ts; scripts/box-job.mjs wraps it);
 *   - "cli": a machine driven by an external command-line tool (ship, job, wait, fetch from config), queued on a
 *     lock-only GPU lock (its own module).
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
  /** Where the transport puts the step's log and local copies of `results` (default: STATE/submit-steps/<tag>). */
  localDir?: string;
  /** The workspace's git paths a preflight failure may name: a missing or broken one of these is the change's fault. */
  changed?: string[];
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

/** timedOut: killed at timeoutMs (code is then 124, like timeout(1); a remote command's own 124 has timedOut unset). */
export type SpawnFn = (cmd: string, args: string[], opts?: { input?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; cwd?: string; onData?: (s: string) => void }) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>;

export interface TransportDeps {
  /** Injected for tests: runs a process and returns its exit code and output. */
  spawn?: SpawnFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Progress lines as they happen (the runner's log); default: nowhere. */
  out?: (text: string) => void;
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

/** Register the built-in transports (each module registers itself when imported). */
export async function loadTransports(): Promise<void> {
  await import("./transport-local.ts");
  await import("./transport-saferun.ts");
  await import("./transport-boxjob.ts");
  await import("./transport-cli.ts");
}

/** At most this much of a step's log is kept in a StepResult (the head is dropped: errors and summaries come last). */
export const TAIL_CHARS = 16_000;
/** The log's tail, with every contract line (LOOM_PAIR, LOOM_GATE, LOOM_PHASE) of the dropped head kept in front. */
export function tailOf(s: string, n = TAIL_CHARS): string {
  if (s.length <= n) return s;
  const contract = s.slice(0, s.length - n).split("\n").filter((l) => /^LOOM_(?:PAIR|GATE|PHASE)\b/.test(l));
  return [...contract, s.slice(-n)].join("\n");
}

/** The default process runner for transports: argv, captured output, a timeout (exit 124 like timeout(1)). */
export const spawnCollect: SpawnFn = (cmd, args, opts = {}) => {
  return import("node:child_process").then(
    ({ spawn }) =>
      new Promise((resolve) => {
        const child = spawn(cmd, args, { stdio: [opts.input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: opts.env ?? process.env, cwd: opts.cwd, detached: process.platform !== "win32" });
        let stdout = "";
        let stderr = "";
        let timedOut = false;
        child.stdout!.on("data", (d) => {
          stdout += d;
          opts.onData?.(String(d));
        });
        child.stderr!.on("data", (d) => {
          stderr += d;
          opts.onData?.(String(d));
        });
        if (opts.input !== undefined) child.stdin!.end(opts.input);
        const timer = opts.timeoutMs
          ? setTimeout(() => {
              timedOut = true;
              try {
                // The whole group: a step's servers die with it.
                process.kill(-child.pid!, "SIGKILL");
              } catch {
                child.kill("SIGKILL");
              }
            }, opts.timeoutMs)
          : undefined;
        child.on("error", (e) => {
          clearTimeout(timer);
          resolve({ code: 127, stdout, stderr: stderr + String(e.message) });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ code: timedOut ? 124 : (code ?? 255), stdout, stderr, ...(timedOut ? { timedOut } : {}) });
        });
      }),
  );
};
