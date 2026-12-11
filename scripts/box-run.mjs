// GPU work on a box through the box's own runner (boxes[].safeRun; lib/boxrun.ts): preflight, the box's queue (the
// harness GPU lock), a detached run, wait (reconnecting), a fault report on a halt. Started by job_start box: NAME as
// an ordinary harness job, so its end wakes the agent.
//
//   node box-run.mjs WORKSPACE BOX REQUEST.json

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

const [ws, boxName, reqFile] = process.argv.slice(2);
if (!ws || !boxName || !reqFile) {
  console.error("usage: box-run.mjs WORKSPACE BOX REQUEST.json");
  process.exit(2);
}
const { loadConfig, lockDevices } = await import("../lib/config.ts");
const { findBox } = await import("../lib/box.ts");
const { acquire, gpuStatus, QueueFullError } = await import("../lib/gpulock.ts");
const { emitEvent } = await import("../lib/events.ts");
const br = await import("../lib/boxrun.ts");

const cfg = loadConfig(ws);
const box = findBox(cfg, boxName);
const sr = box.safeRun;
if (!sr) {
  console.error(`box ${boxName} has no safeRun in loom-distro.json`);
  process.exit(2);
}
const req = JSON.parse(fs.readFileSync(reqFile, "utf-8"));
const test = !!process.env.LOOM_DISTRO_TEST;
const say = (m) => console.log(`[box-run ${new Date().toISOString().slice(11, 19)}] ${m}`);
// The device lock(s) it takes (boxes[].devices): only the device it runs on; both or none: all of them.
let devices;
try {
  devices = lockDevices(cfg, boxName, req.device);
} catch (e) {
  console.error(e.message);
  process.exit(2);
}
const lockName = devices ? `${boxName}:${devices.join("+")}` : boxName;

/** One ssh call; retried while the connection itself fails (exit 255), up to `tries`. */
function ssh(remote, { tries = 1, quiet = false } = {}) {
  const [bin, args] = br.sshArgv(box, remote);
  for (let i = 1; ; i++) {
    const r = spawnSync(bin, args, { encoding: "utf-8", timeout: 15 * 60_000 });
    const code = r.status ?? 255;
    if (code !== 255 || i >= tries) {
      if (!quiet && r.stdout) process.stdout.write(r.stdout);
      if (r.stderr) process.stderr.write(r.stderr);
      return { code, out: r.stdout ?? "" };
    }
    say(`ssh to ${boxName} failed (try ${i}/${tries}); retrying`);
    spawnSync("sleep", [String(test ? 0 : Math.min(60, 5 * i))]);
  }
}

// The run's phases (lib/boxruns.ts): queued, acquired, released here; the run's own LOOM_PHASE markers from its log.
const { appendBoxRun, phaseMarkers, STAGES } = await import("../lib/boxruns.ts");
const phases = {};
let marked = [];
let runOut = "";
let lock;
let screenRow;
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
const stamp = (name) => {
  phases[name] = new Date().toISOString();
  writeMeta();
};
const finish = (rc, extra = "") => {
  if (lock && !phases.released) {
    lock.release();
    stamp("released");
  }
  const own = phaseMarkers(runOut);
  Object.assign(phases, own.phases);
  marked = own.marked;
  if (Object.keys(own.phases).length) writeMeta();
  const span = (a, b) => (phases[a] && phases[b] ? Math.max(0, Math.round((Date.parse(phases[b]) - Date.parse(phases[a])) / 1000)) : 0);
  try {
    appendBoxRun(cfg.stateDir, {
      ts: new Date().toISOString(), tag: req.tag, box: boxName, ...(devices ? { devices } : {}), who: req.who, ...(req.lever ? { lever: req.lever } : {}),
      stage: STAGES.includes(req.stage) ? req.stage : "other", priority: req.priority, exit: rc, verdict: br.describeExit(rc), phases, ...(marked.length ? { marked } : {}),
      waitS: span("queued", "acquired"), gpuS: span("acquired", "released"), ...(req.results?.length ? { results: req.results } : {}), ...(req.log ? { log: req.log } : {}), ...(screenRow ? { screen: screenRow } : {}),
    });
  } catch (e) {
    say(`could not record the run in box-runs.jsonl: ${e.message}`);
  }
  say(`${req.tag}: ${br.describeExit(rc)}${extra}`);
  process.exit(rc);
};

// 1. Preflight: the box is not halted; the scripts, paths and interpreters exist, parse and take their arguments. No GPU, no lock.
// boxRun.lookAhead: the parts that load the box's CPU (the argument check runs the script's imports, the dry run the
// whole command) never run while another timing run holds the box; they wait for this run's own turn in the queue.
const othersTiming = () => gpuStatus(cfg.stateDir, boxName).holders.some((h) => h.timing && h.id !== lock?.id);
const defer = !!cfg.boxRun.lookAhead && othersTiming();
if (req.dryRun && !sr.dryRunEnv) finish(2, `: box ${boxName} has no safeRun.dryRunEnv (its scripts' dry-run variable)`);
// The commands to check: the run's, and its screen's when the screen will run (each in its own shell, as they run).
const cmds = [...(req.screen?.cmd && cfg.boxRun.screen.enabled ? [req.screen.cmd] : []), req.cmd];
const deepScript = (o) => cmds.map((c) => `(${br.deepPreflightScript(sr, c, o)})`).join(" && ");
const heavyChecks = (argCheck) => {
  if (argCheck) {
    const p = ssh(deepScript({}), { tries: 5 });
    if (p.code !== 0) finish(p.code === 255 ? 255 : p.code);
  }
  if (req.dryRun) {
    const dry = ssh(br.dryRunScript(sr, req.cmd), { tries: 3 });
    if (dry.code !== 0) finish(dry.code === 255 ? 255 : 5);
  }
};
const pre = ssh(cfg.boxRun.deepPreflight ? deepScript({ argCheck: !defer }) : br.preflightScript(sr, cmds.flatMap((c) => br.scriptsOf(c))), { tries: 5 });
if (pre.code !== 0) finish(pre.code === 255 ? 255 : pre.code);
if (defer) say(`${boxName} is measuring: the argument check${req.dryRun ? " and the dry run" : ""} wait for this run's turn`);
else heavyChecks(false);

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
  finish(7, "; queue it again when one of them has started");
}
stamp("acquired");
if (defer) {
  // Our turn; on a box with devices another device may still be measuring: then they are skipped, not run beside it.
  if (othersTiming()) say(`skipped the deferred checks: a timing run holds another device of ${boxName}`);
  else heavyChecks(!!cfg.boxRun.deepPreflight);
}
/** A detached run on the box, then the wait for it; a dropped connection does not lose it. */
function runOnBox(r) {
  const start = ssh(br.startScript(sr, r), { tries: 5 });
  if (start.code !== 0) finish(start.code, ": the run did not start");
  say(`started ${r.tag} on ${boxName}`);
  const maxS = test ? 2 : 600;
  for (;;) {
    const w = ssh(br.waitScript(sr, r.tag, maxS), { tries: 30, quiet: true });
    if (w.code === 124) continue; // still running
    if (w.code === 255) {
      say(`lost ${boxName} for good; the run ${r.tag} may still be going (${sr.wait} ${r.tag})`);
      return { rc: 255, out: "" };
    }
    process.stdout.write(w.out);
    return { rc: w.code, out: w.out };
  }
}

let rc = 1;
try {
  // 2b. The screen (boxRun.screen, lib/screen.ts): a short paired perf run first, under the same lock; it can only
  // reject. A screen that fails, halts or prints no LOOM_SCREEN lines does not stop the full run.
  if (req.screen?.cmd && cfg.boxRun.screen.enabled) {
    const { parseScreen, screenVerdict } = await import("../lib/screen.ts");
    const sres = runOnBox({ ...req, tag: `${req.tag}-screen`.slice(0, 100), cmd: req.screen.cmd, timeoutS: req.screen.timeoutS ?? req.timeoutS });
    if (sres.rc === 99 || sres.rc === 255) {
      rc = sres.rc;
      runOut = sres.out;
    } else {
      const v = screenVerdict(parseScreen(sres.out), cfg.boxRun.screen);
      if (v.pairs) screenRow = { verdict: v.verdict, bestUpperPct: v.bestUpperPct, barPct: v.barPct, pairs: v.pairs };
      say(v.pairs ? `screen: ${v.verdict} (${v.pairs} pair(s); best bound ${v.metric} ${v.bestUpperPct}% vs bar ${v.barPct}%)` : `screen: no LOOM_SCREEN lines (exit ${sres.rc}); the full run decides`);
      if (v.verdict === "reject") finish(8, `; best bound ${v.metric} ${v.bestUpperPct}% is under the bar ${v.barPct}%: the full run was not started`);
    }
  } else if (req.screen?.cmd) say("screen skipped: boxRun.screen is off; the full run decides");
  // 3. The run.
  if (rc !== 99 && rc !== 255) {
    const res = runOnBox(req);
    runOut = res.out;
    rc = res.rc;
  }
} finally {
  lock.release();
  stamp("released");
}

// The run's result files as a table, last in the output, so the job's end message carries it (lib/results.ts).
if (req.results?.length && rc !== 255) {
  const { remoteCat, resultsTable, splitRemote } = await import("../lib/results.ts");
  const r = ssh(remoteCat(req.results), { tries: 3, quiet: true });
  const files = r.code === 0 ? splitRemote(r.out) : [];
  const parsed = files.flatMap((f) => {
    try {
      return [{ name: f.name, data: JSON.parse(f.text) }];
    } catch {
      return [];
    }
  });
  console.log(parsed.length ? `== results\n${resultsTable(parsed, { keys: req.keys, maxRows: 40 })}` : `== results: none of ${req.results.join(" ")} found on ${boxName}`);
}

// 4. A halt: the fault report and an incident; the script denied when the box says so.
if (rc === 99) {
  const f = ssh(br.faultScript(sr), { tries: 3, quiet: true });
  const dir = path.join(cfg.stateDir, "box-run");
  fs.mkdirSync(dir, { recursive: true });
  const report = path.join(dir, `${req.tag}.fault.md`);
  fs.writeFileSync(report, `# ${req.tag} halted ${boxName}\n\ncommand: ${req.cmd}\n\n${f.out}`);
  let denied = "";
  const scripts = br.scriptsOf(req.cmd);
  if (sr.denyOnFault && scripts.length) {
    const d = ssh(br.denyAppendScript(sr, scripts.map((s) => br.denyLines(s, req.tag, new Date())).join("")), { tries: 3 });
    if (d.code === 0) denied = `; ${scripts.join(", ")} added to DENY`;
  }
  emitEvent(cfg, "incident", `${req.tag} halted ${boxName}${denied}; fault report ${report}; a person clears the halt: loom-pi gpu halt-clear ${boxName}`, { box: boxName, tag: req.tag, report });
  finish(rc, `. Fault report: ${report}${denied}`);
}
finish(rc);
