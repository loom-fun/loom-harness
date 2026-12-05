// A job that runs on a box (job_start box: NAME; docs/redesign-2026-11-25.md F4.1): wait until the box's trial runner is
// not running a trial there, hold the box (its runner takes no trial meanwhile; lib/box.ts), run the command there
// through box-exec.mjs, release the hold and exit with the command's code. It runs as an ordinary harness job, so its
// end wakes the agent: no polling of a remote log.
//
//   node box-job.mjs WORKSPACE BOX COMMAND

import { spawn } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const [ws, name, cmd] = process.argv.slice(2);
if (!ws || !name || !cmd) {
  console.error("usage: box-job.mjs WORKSPACE BOX COMMAND");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { acquireBoxJobLocks, findBox } = await import("../lib/box.ts");
const { readState } = await import("../lib/state.ts");

const cfg = loadConfig(ws);
findBox(cfg, name);
const pollMs = process.env.LOOM_DISTRO_TEST && process.env.BOX_JOB_POLL_MS ? Number(process.env.BOX_JOB_POLL_MS) : 15_000;
const locks = await acquireBoxJobLocks({
  stateDir: cfg.stateDir,
  box: name,
  pid: process.pid,
  reason: `box job (pid ${process.pid})`,
  gpuLocksEnabled: Boolean(cfg.gpuLocks.enabled),
  readTrial: () => readState(cfg.stateDir).boxes?.[name]?.trial,
  pollMs,
  log: (m) => console.log(m),
  acquireGpu: async () => {
    const { acquire } = await import("../lib/gpulock.ts");
    return acquire(
      cfg.stateDir,
      name,
      { who: "box job", purpose: cmd.slice(0, 120), priority: "other", timing: true },
      { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (why) => console.log(`waiting for GPU ${name}: ${why}`) },
    );
  },
});
console.log(`holding box ${name}; running there`);
const exec = path.join(path.dirname(fileURLToPath(import.meta.url)), "box-exec.mjs");
const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", exec, ws, name, cmd], { stdio: ["ignore", "inherit", "inherit"] });
const release = () => locks.release();
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { release(); child.kill("SIGTERM"); });
child.on("exit", (code, signal) => {
  release();
  console.log(`box ${name}: exit ${code ?? signal}; hold released`);
  process.exit(code ?? 1);
});
