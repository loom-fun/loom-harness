/**
 * The "cli" transport (docs/submit.md, lib/transport.ts): a machine the harness has no ssh box entry for, driven by an
 * external CLI that starts a detached job, waits for it, fetches its files and kills it (cli.machines in config; a
 * lab CLI for leased Windows machines is the worked example in templates/recipes/qwen4/). The step queues on the
 * harness's GPU lock for the machine first (gpuLocks.lockOnly: the lock replaces lanes' hand-rolled lock directories on
 * the machine and their BUSY retries), holds it for the whole job, and maps the CLI's own failures onto box-run's exit
 * codes (lib/boxrun.ts describeExit): unreachable 255, busy 7, timeout 124, missing configuration 3. A job keeps
 * running when the CLI's connection drops (that is why it is detached), so a failed `wait` is retried, not fatal.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CliMachine } from "./config.ts";
import { defaultRunner } from "./exec.ts";
import { QueueFullError, acquire } from "./gpulock.ts";
import { type StepRequest, type StepResult, type Transport, type TransportDeps, registerTransport } from "./transport.ts";

type Spawn = NonNullable<TransportDeps["spawn"]>;

/** Common ssh failures in a CLI's output: the machine could not be reached, nothing ran or the link dropped. */
export const UNREACHABLE = /exit(?:ed)? 255\b|ssh: |Connection (?:closed|reset|timed out|refused)|kex_exchange|Broken pipe|No route to host|Could not resolve|Connection to \S+ closed/i;
/** Consecutive failed `wait` calls tolerated (the job runs on) before the step is called unreachable. */
const WAIT_ERRORS = 3;
const TAIL_CHARS = 16_000;
const CONTRACT = /^(?:LOOM_PAIR|LOOM_GATE|LOOM_PHASE)\b/;

const defaultSpawn: Spawn = async (cmd, args, opts) => {
  const r = await defaultRunner(cmd, args, { input: opts?.input, timeoutMs: opts?.timeoutMs, memoryMax: false });
  return { code: r.timedOut ? 124 : (r.code ?? 255), stdout: r.stdout, stderr: r.stderr };
};

/** A job name any CLI accepts: [A-Za-z0-9_.-], at most 64 characters. */
export const jobName = (tag: string) => tag.replace(/[^A-Za-z0-9_.-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64) || "step";

/** An argv template filled: `{key}` from vals (unknown keys stay), `~/` expanded in the program. */
export function fillArgv(argv: string[], vals: Record<string, string>): string[] {
  const out = argv.map((a) => a.replace(/\{(\w+)\}/g, (m, k) => vals[k] ?? m));
  if (out[0]?.startsWith("~/")) out[0] = path.join(os.homedir(), out[0].slice(2));
  return out;
}

/**
 * The step's log tail: the last TAIL_CHARS of the log, with every contract line (LOOM_PAIR/GATE/PHASE) that falls
 * before that window kept in front, in order, so a long bench log still hands over all its pairs.
 */
export function tailWithContract(log: string): string {
  if (log.length <= TAIL_CHARS) return log;
  const cut = log.length - TAIL_CHARS;
  const early = log.slice(0, cut).split("\n").filter((l) => CONTRACT.test(l));
  return [...early, log.slice(cut)].join("\n");
}

/** LOOM_PHASE NAME EPOCH_S markers in a log, as ISO times. */
export function phaseMarks(log: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of log.matchAll(/^LOOM_PHASE[ \t]+(\S+)[ \t]+(\d+(?:\.\d+)?)/gm)) out[m[1]] = new Date(Number(m[2]) * 1000).toISOString();
  return out;
}

const isAbsoluteRemote = (p: string) => /^(?:[A-Za-z]:|[\\/]|~)/.test(p);

export const cliTransport: Transport = {
  name: "cli",
  async run(cfg: any, req: StepRequest, deps: TransportDeps = {}): Promise<StepResult> {
    const spawn = deps.spawn ?? defaultSpawn;
    const now = deps.now ?? Date.now;
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const iso = () => new Date(now()).toISOString();
    const phases: Record<string, string> = { queued: iso() };
    const files: Record<string, string> = {};
    const notes: string[] = [];
    const done = (rc: number, log: string, waitS = 0, holdS = 0): StepResult => ({
      rc,
      tail: tailWithContract([...notes, log].filter(Boolean).join("\n")),
      files,
      phases: { ...phases, ...phaseMarks(log) },
      waitS,
      holdS,
    });

    const m: CliMachine | undefined = cfg?.cli?.machines?.[req.box];
    if (!m?.start?.length || !m?.wait?.length) return done(3, `cli transport: no cli.machines["${req.box}"] with start and wait commands in the config`);
    const name = jobName(req.tag);
    const vals: Record<string, string> = { ...(m.vars ?? {}), name, box: req.box };
    const unreachable = m.unreachablePattern ? new RegExp(m.unreachablePattern, "i") : UNREACHABLE;

    // Queue on the machine's GPU lock (one device, or the whole machine) like every other GPU user of this harness.
    const lockName = req.device ? `${req.box}:${req.device}` : req.box;
    const t0 = now();
    let lock: { release: () => boolean } | undefined;
    try {
      lock = await acquire(
        cfg.stateDir,
        lockName,
        { who: req.who, purpose: `${req.stage} ${req.tag}${req.lever ? ` (${req.lever})` : ""}`, priority: req.priority ?? "trial", timing: req.timing ?? true, ...(req.timeoutS ? { etaMin: Math.ceil(req.timeoutS / 60) } : {}) },
        { sleep, share: cfg.gpuLocks?.share, maxWaitMin: cfg.gpuLocks?.maxWaitMin, timeoutMs: (cfg.cli?.lockTimeoutMin ?? 240) * 60_000, pollMs: 5000 },
      );
    } catch (e) {
      const why = (e as Error).message;
      return done(7, `cli transport: ${lockName} busy: ${why}${e instanceof QueueFullError ? "" : " (queued too long)"}`, (now() - t0) / 1000);
    }
    const tAcq = now();
    phases.acquired = iso();
    const waitS = (tAcq - t0) / 1000;
    const res = await (async (): Promise<StepResult> => {
      const start = await spawn(fillArgv(m.start, vals)[0], fillArgv(m.start, vals).slice(1), { input: req.cmd, timeoutMs: 300_000 });
      if (start.code !== 0) {
        const out = `${start.stdout}\n${start.stderr}`.trim();
        return done(unreachable.test(out) ? 255 : 3, `cli transport: starting job ${name} on ${req.box} failed (exit ${start.code}):\n${out}`, waitS, (now() - tAcq) / 1000);
      }
      phases.started = iso();

      // Wait in chunks until the job ends or the step's timeout passes; a failed wait (ssh drop) is retried.
      const deadline = now() + (req.timeoutS ?? 3600) * 1000;
      const exitRe = m.exitPattern ? new RegExp(m.exitPattern, "m") : undefined;
      const lostRe = m.lostPattern ? new RegExp(m.lostPattern, "i") : undefined;
      const timeoutRc = m.waitTimeoutRc ?? 124;
      let errors = 0;
      let rc: number | undefined;
      let waitOut = "";
      for (;;) {
        const left = Math.ceil((deadline - now()) / 1000);
        if (left <= 0) break;
        const chunk = Math.max(1, Math.min(cfg.cli?.waitChunkS ?? 600, left));
        const argv = fillArgv(m.wait, { ...vals, timeoutS: String(chunk) });
        const w = await spawn(argv[0], argv.slice(1), { timeoutMs: (chunk + 120) * 1000 });
        const out = `${w.stdout}\n${w.stderr}`;
        const hit = exitRe?.exec(w.stdout);
        if (hit) {
          rc = Number(hit[1]);
          waitOut = w.stdout;
          break;
        }
        if (lostRe?.test(out)) {
          notes.push(`cli transport: job ${name} on ${req.box} vanished without an exit code`);
          return done(255, w.stdout.trim(), waitS, (now() - tAcq) / 1000);
        }
        if (w.code === timeoutRc && !unreachable.test(w.stderr)) {
          errors = 0;
          continue;
        }
        if (!exitRe && !unreachable.test(out)) {
          rc = w.code;
          waitOut = w.stdout;
          break;
        }
        if (++errors >= WAIT_ERRORS) {
          return done(255, `cli transport: waiting for job ${name} on ${req.box} failed ${errors} times in a row; last (exit ${w.code}):\n${out.trim()}`, waitS, (now() - tAcq) / 1000);
        }
        await sleep(30_000);
      }
      phases.ended = iso();
      if (rc === undefined) {
        if (m.kill?.length) {
          const k = fillArgv(m.kill, vals);
          await spawn(k[0], k.slice(1), { timeoutMs: 120_000 }).catch(() => undefined);
        }
        notes.push(`cli transport: job ${name} on ${req.box} still running after ${req.timeoutS ?? 3600} s; killed`);
        return done(124, waitOut, waitS, (now() - tAcq) / 1000);
      }

      // The full log (wait shows only its tail), then the results the step asked for.
      const dir = path.join(cfg.cli?.fetchDir ?? path.join(cfg.stateDir, "cli-fetch"), name);
      fs.mkdirSync(dir, { recursive: true });
      let log = waitOut;
      const fetch = async (remote: string, key: string): Promise<string | undefined> => {
        if (!m.fetch?.length) return undefined;
        const dest = path.join(dir, path.basename(remote.replace(/\\/g, "/")) || key);
        const f = fillArgv(m.fetch, { ...vals, path: remote, dest });
        const r = await spawn(f[0], f.slice(1), { timeoutMs: 600_000 });
        if (r.code !== 0 || !fs.existsSync(dest)) {
          notes.push(`cli transport: could not fetch ${remote} (exit ${r.code}): ${`${r.stdout}\n${r.stderr}`.trim().slice(-300)}`);
          return undefined;
        }
        return dest;
      };
      if (m.log) {
        const lp = await fetch(fillArgv([m.log], vals)[0], "log.txt");
        if (lp) {
          files.log = lp;
          log = fs.readFileSync(lp, "utf-8");
        }
      }
      for (const r of req.results ?? []) {
        if (isAbsoluteRemote(r)) {
          notes.push(`cli transport: ${r} is not under the job's run directory; the CLI fetches run-relative paths only`);
          continue;
        }
        const lp = await fetch(r, r);
        if (lp) files[r] = lp;
      }
      return done(rc, log, waitS, (now() - tAcq) / 1000);
    })().finally(() => lock?.release());
    res.phases.released = iso();
    return res;
  },
};

registerTransport(cliTransport);
