/**
 * The "safeRun" transport: a step on a box through the box's own runner (boxes[].safeRun; lib/boxrun.ts). This is the
 * body box-run.mjs had; box-run.mjs (job_start box: NAME) is now a thin wrapper of runBoxStep, so a job_start and a
 * loom_submit step share one path: preflight (no GPU, no lock), the box's queue (the per-device GPU lock), a detached
 * run and its wait (reconnecting), a halt's fault report, incident and DENY line, and a row in box-runs.jsonl with the
 * run's phases (queued, acquired, released, its own LOOM_PHASE markers).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { type LoomConfig, lockDevices } from "./config.ts";
import { findBox } from "./box.ts";
import { QueueFullError, acquire, gpuStatus } from "./gpulock.ts";
import { emitEvent } from "./events.ts";
import * as br from "./boxrun.ts";
import { STAGES, type Stage, appendBoxRun, phaseMarkers } from "./boxruns.ts";
import { type SpawnFn, type StepRequest, type StepResult, type Transport, registerTransport, spawnCollect, tailOf } from "./transport.ts";

export interface BoxStepDeps {
  spawn?: SpawnFn;
  sleep?: (ms: number) => Promise<void>;
  /** Progress and the run's output, as they happen. */
  out?: (s: string) => void;
  /** Errors before anything ran (an unknown device). */
  err?: (s: string) => void;
  /** Short waits and polls (tests). Default: LOOM_DISTRO_TEST. */
  test?: boolean;
}

export interface BoxStepResult {
  rc: number;
  /** The run's own output (the wait's log). */
  out: string;
  /** Everything said and printed, in order. */
  log: string;
  phases: Record<string, string>;
  waitS: number;
  gpuS: number;
  devices?: string[];
  /** The result files read back from the box (req.results). */
  files: Array<{ name: string; text: string }>;
}

/** One request on a box with safeRun, start to end. Never exits the process; the exit code is `rc`. */
export async function runBoxStep(cfg: LoomConfig, boxName: string, req: br.BoxRunRequest, deps: BoxStepDeps = {}): Promise<BoxStepResult> {
  const spawn = deps.spawn ?? spawnCollect;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const test = deps.test ?? !!process.env.LOOM_DISTRO_TEST;
  let log = "";
  const out = (s: string) => {
    log += s;
    deps.out?.(s);
  };
  const say = (m: string) => out(`[box-run ${new Date().toISOString().slice(11, 19)}] ${m}\n`);
  const box = findBox(cfg, boxName);
  const sr = box.safeRun;
  const empty = (rc: number): BoxStepResult => ({ rc, out: "", log, phases: {}, waitS: 0, gpuS: 0, files: [] });
  if (!sr) {
    deps.err?.(`box ${boxName} has no safeRun in loom-distro.json\n`);
    return empty(2);
  }
  // The device lock(s) it takes (boxes[].devices): only the device it runs on; both or none: all of them.
  let devices: string[] | undefined;
  try {
    devices = lockDevices(cfg, boxName, req.device);
  } catch (e) {
    deps.err?.(`${(e as Error).message}\n`);
    return empty(2);
  }
  const lockName = devices ? `${boxName}:${devices.join("+")}` : boxName;

  /** One ssh call; retried while the connection itself fails (exit 255), up to `tries`. */
  const ssh = async (remote: string, { tries = 1, quiet = false } = {}) => {
    const [bin, args] = br.sshArgv(box, remote);
    for (let i = 1; ; i++) {
      const r = await spawn(bin, args, { timeoutMs: 15 * 60_000 });
      // A hung ssh is a lost connection (as spawnSync's timeout was); the wait script's own 124 means "still running".
      const code = r.timedOut ? 255 : r.code;
      if (code !== 255 || i >= tries) {
        if (!quiet && r.stdout) out(r.stdout);
        if (r.stderr) out(r.stderr);
        return { code, out: r.stdout ?? "" };
      }
      say(`ssh to ${boxName} failed (try ${i}/${tries}); retrying`);
      await sleep(test ? 0 : Math.min(60, 5 * i) * 1000);
    }
  };

  const phases: Record<string, string> = {};
  let runOut = "";
  let lock: { id: string; release: () => boolean } | undefined;
  let screenRow: { verdict: "pass" | "reject"; bestUpperPct: number; barPct: number; pairs: number } | undefined;
  let files: Array<{ name: string; text: string }> = [];
  // Into the job's meta too (where a run is: queued, acquired, ...), when job_start passed its path.
  const writeMeta = () => {
    if (!req.jobMeta) return;
    try {
      const m = JSON.parse(fs.readFileSync(req.jobMeta, "utf-8"));
      fs.writeFileSync(req.jobMeta, JSON.stringify({ ...m, phases: { ...m.phases, ...phases } }));
    } catch {
      // no meta (run by hand)
    }
  };
  const stamp = (name: string) => {
    phases[name] = new Date().toISOString();
    writeMeta();
  };
  const span = (a: string, b: string) => (phases[a] && phases[b] ? Math.max(0, Math.round((Date.parse(phases[b]) - Date.parse(phases[a])) / 1000)) : 0);
  const done = (rc: number, extra = ""): BoxStepResult => {
    if (lock && !phases.released) {
      lock.release();
      stamp("released");
    }
    const own = phaseMarkers(runOut);
    Object.assign(phases, own.phases);
    if (Object.keys(own.phases).length) writeMeta();
    try {
      appendBoxRun(cfg.stateDir, {
        ts: new Date().toISOString(), tag: req.tag, box: boxName, ...(devices ? { devices } : {}), who: req.who, ...(req.lever ? { lever: req.lever } : {}),
        stage: (STAGES as readonly string[]).includes(req.stage ?? "") ? (req.stage as Stage) : "other", priority: req.priority, exit: rc, verdict: br.describeExit(rc), phases, ...(own.marked.length ? { marked: own.marked } : {}),
        waitS: span("queued", "acquired"), gpuS: span("acquired", "released"), ...(req.results?.length ? { results: req.results } : {}), ...(req.log ? { log: req.log } : {}), ...(screenRow ? { screen: screenRow } : {}),
      });
    } catch (e) {
      say(`could not record the run in box-runs.jsonl: ${(e as Error).message}`);
    }
    say(`${req.tag}: ${br.describeExit(rc)}${extra}`);
    return { rc, out: runOut, log, phases, waitS: span("queued", "acquired"), gpuS: span("acquired", "released"), ...(devices ? { devices } : {}), files };
  };

  // 1. Preflight: the box is not halted; the scripts, paths and interpreters exist, parse and take their arguments. No GPU, no lock.
  // boxRun.lookAhead: the parts that load the box's CPU (the argument check runs the script's imports, the dry run the
  // whole command) never run while another timing run holds the box; they wait for this run's own turn in the queue.
  const othersTiming = () => gpuStatus(cfg.stateDir, boxName).holders.some((h) => h.timing && h.id !== lock?.id);
  const defer = !!cfg.boxRun.lookAhead && othersTiming();
  if (req.dryRun && !sr.dryRunEnv) return done(2, `: box ${boxName} has no safeRun.dryRunEnv (its scripts' dry-run variable)`);
  // The commands to check: the run's, and its screen's when the screen will run (each in its own shell, as they run).
  const cmds = [...(req.screen?.cmd && cfg.boxRun.screen.enabled ? [req.screen.cmd] : []), req.cmd];
  const deepScript = (o: { argCheck?: boolean }) => cmds.map((c) => `(${br.deepPreflightScript(sr, c, o)})`).join(" && ");
  /** The CPU-heavy checks; a non-zero code to stop with, or undefined. */
  const heavyChecks = async (argCheck: boolean): Promise<number | undefined> => {
    if (argCheck) {
      const p = await ssh(deepScript({}), { tries: 5 });
      if (p.code !== 0) return p.code === 255 ? 255 : p.code;
    }
    if (req.dryRun) {
      const dry = await ssh(br.dryRunScript(sr, req.cmd), { tries: 3 });
      if (dry.code !== 0) return dry.code === 255 ? 255 : 5;
    }
    return undefined;
  };
  const pre = await ssh(cfg.boxRun.deepPreflight ? deepScript({ argCheck: !defer }) : br.preflightScript(sr, cmds.flatMap((c) => br.scriptsOf(c))), { tries: 5 });
  if (pre.code !== 0) return done(pre.code === 255 ? 255 : pre.code);
  if (defer) say(`${boxName} is measuring: the argument check${req.dryRun ? " and the dry run" : ""} wait for this run's turn`);
  else {
    const stop = await heavyChecks(false);
    if (stop !== undefined) return done(stop);
  }

  // 2. The box's queue: the harness GPU lock for this box (or its device), by priority (loom-pi gpu status BOX shows it).
  // A short run (boxRun.shortS) goes ahead of longer ones of its priority; a lane's queued runs are capped per device.
  const short = !!req.timeoutS && req.timeoutS <= cfg.boxRun.shortS;
  stamp("queued");
  try {
    lock = await acquire(
      cfg.stateDir,
      lockName,
      { who: req.who, purpose: req.cmd.slice(0, 120), priority: req.priority, timing: true, ...(short ? { short } : {}), ...(req.fill ? { fill: true } : {}) },
      { maxWaitMin: cfg.gpuLocks.maxWaitMin, maxQueuedPerLane: cfg.boxRun.maxQueuedPerLane, pollMs: test ? 50 : 5000, onWait: (why, pos) => say(`queued for ${lockName}: position ${pos} (${why})`) },
    );
  } catch (e) {
    if (!(e instanceof QueueFullError)) throw e;
    say(e.message);
    return done(7, "; queue it again when one of them has started");
  }
  stamp("acquired");
  if (defer) {
    // Our turn; on a box with devices another device may still be measuring: then they are skipped, not run beside it.
    if (othersTiming()) say(`skipped the deferred checks: a timing run holds another device of ${boxName}`);
    else {
      const stop = await heavyChecks(!!cfg.boxRun.deepPreflight);
      if (stop !== undefined) return done(stop);
    }
  }
  /** A detached run on the box, then the wait for it; a dropped connection does not lose it. */
  const runOnBox = async (r: br.BoxRunRequest): Promise<{ rc: number; out: string; started: boolean }> => {
    const start = await ssh(br.startScript(sr, r), { tries: 5 });
    if (start.code !== 0) return { rc: start.code, out: "", started: false };
    say(`started ${r.tag} on ${boxName}`);
    const maxS = test ? 2 : 600;
    for (;;) {
      const w = await ssh(br.waitScript(sr, r.tag, maxS), { tries: 30, quiet: true });
      if (w.code === 124) continue; // still running
      if (w.code === 255) {
        say(`lost ${boxName} for good; the run ${r.tag} may still be going (${sr.wait} ${r.tag})`);
        return { rc: 255, out: "", started: true };
      }
      out(w.out);
      return { rc: w.code, out: w.out, started: true };
    }
  };

  let rc = 1;
  try {
    // 2b. The screen (boxRun.screen, lib/screen.ts): a short paired perf run first, under the same lock; it can only
    // reject. A screen that fails, halts or prints no LOOM_SCREEN lines does not stop the full run.
    if (req.screen?.cmd && cfg.boxRun.screen.enabled) {
      const { parseScreen, screenVerdict } = await import("./screen.ts");
      const sres = await runOnBox({ ...req, tag: `${req.tag}-screen`.slice(0, 100), cmd: req.screen.cmd, timeoutS: req.screen.timeoutS ?? req.timeoutS });
      if (!sres.started) return done(sres.rc, ": the run did not start");
      if (sres.rc === 99 || sres.rc === 255) {
        rc = sres.rc;
        runOut = sres.out;
      } else {
        const v = screenVerdict(parseScreen(sres.out), cfg.boxRun.screen);
        if (v.pairs) screenRow = { verdict: v.verdict, bestUpperPct: v.bestUpperPct, barPct: v.barPct, pairs: v.pairs };
        say(v.pairs ? `screen: ${v.verdict} (${v.pairs} pair(s); best bound ${v.metric} ${v.bestUpperPct}% vs bar ${v.barPct}%)` : `screen: no LOOM_SCREEN lines (exit ${sres.rc}); the full run decides`);
        if (v.verdict === "reject") return done(8, `; best bound ${v.metric} ${v.bestUpperPct}% is under the bar ${v.barPct}%: the full run was not started`);
      }
    } else if (req.screen?.cmd) say("screen skipped: boxRun.screen is off; the full run decides");
    // 3. The run.
    if (rc !== 99 && rc !== 255) {
      const res = await runOnBox(req);
      if (!res.started) return done(res.rc, ": the run did not start");
      runOut = res.out;
      rc = res.rc;
    }
  } finally {
    if (!phases.released) {
      lock!.release();
      stamp("released");
    }
  }

  // The run's result files as a table, last in the output, so the job's end message carries it (lib/results.ts).
  if (req.results?.length && rc !== 255) {
    const { remoteCat, resultsTable, splitRemote } = await import("./results.ts");
    const r = await ssh(remoteCat(req.results), { tries: 3, quiet: true });
    files = r.code === 0 ? splitRemote(r.out) : [];
    const parsed = files.flatMap((f) => {
      try {
        return [{ name: f.name, data: JSON.parse(f.text) }];
      } catch {
        return [];
      }
    });
    out(parsed.length ? `== results\n${resultsTable(parsed, { keys: req.keys, maxRows: 40 })}\n` : `== results: none of ${req.results.join(" ")} found on ${boxName}\n`);
  }

  // 4. A halt: the fault report and an incident; the script denied when the box says so.
  if (rc === 99) {
    const f = await ssh(br.faultScript(sr), { tries: 3, quiet: true });
    const dir = path.join(cfg.stateDir, "box-run");
    fs.mkdirSync(dir, { recursive: true });
    const report = path.join(dir, `${req.tag}.fault.md`);
    fs.writeFileSync(report, `# ${req.tag} halted ${boxName}\n\ncommand: ${req.cmd}\n\n${f.out}`);
    let denied = "";
    const scripts = br.scriptsOf(req.cmd);
    if (sr.denyOnFault && scripts.length) {
      const d = await ssh(br.denyAppendScript(sr, scripts.map((s) => br.denyLines(s, req.tag, new Date())).join("")), { tries: 3 });
      if (d.code === 0) denied = `; ${scripts.join(", ")} added to DENY`;
    }
    emitEvent(cfg, "incident", `${req.tag} halted ${boxName}${denied}; fault report ${report}; a person clears the halt: loom-pi gpu halt-clear ${boxName}`, { box: boxName, tag: req.tag, report });
    return done(rc, `. Fault report: ${report}${denied}`);
  }
  return done(rc);
}

/** Local copies of a step's result files, by the name asked for (the glob), under `dir`. */
export function saveFiles(dir: string, asked: string[] | undefined, got: Array<{ name: string; text: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!got.length) return out;
  fs.mkdirSync(dir, { recursive: true });
  for (const f of got) {
    const local = path.join(dir, path.basename(f.name));
    fs.writeFileSync(local, f.text);
    const key = asked?.find((g) => g === f.name) ?? f.name;
    out[key] = local;
  }
  return out;
}

export const stepDir = (cfg: Pick<LoomConfig, "stateDir">, req: Pick<StepRequest, "tag" | "localDir">) => req.localDir ?? path.join(cfg.stateDir, "submit-steps", req.tag);

export const saferun: Transport = {
  name: "safeRun",
  async run(cfg: LoomConfig, req: StepRequest, deps = {}): Promise<StepResult> {
    const r = await runBoxStep(
      cfg,
      req.box,
      { tag: req.tag, cmd: req.cmd, priority: req.priority ?? "trial", device: req.device, timeoutS: req.timeoutS, who: req.who, lever: req.lever, stage: req.stage, results: req.results },
      { spawn: deps.spawn, sleep: deps.sleep, out: deps.out, err: deps.out },
    );
    const dir = stepDir(cfg, req);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "step.log"), r.log);
    return { rc: r.rc, tail: tailOf(r.log), files: saveFiles(dir, req.results, r.files), phases: r.phases, waitS: r.waitS, holdS: r.gpuS };
  },
};

registerTransport(saferun);
