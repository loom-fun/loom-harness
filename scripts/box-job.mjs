// A job that runs on a box (job_start box: NAME; docs/redesign-2026-11-25.md F4.1): wait until the box's trial runner is
// not running a trial there, hold the box (its runner takes no trial meanwhile; lib/box.ts), run the command there
// through box-exec.mjs, release the hold and exit with the command's code. It runs as an ordinary harness job, so its
// end wakes the agent: no polling of a remote log. The hold is lib/transport-boxjob.ts holdBox, which loom_submit's
// "boxjob" transport uses too.
//
//   node box-job.mjs WORKSPACE BOX COMMAND

import { spawn } from "node:child_process";

const [ws, name, cmd] = process.argv.slice(2);
if (!ws || !name || !cmd) {
  console.error("usage: box-job.mjs WORKSPACE BOX COMMAND");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { boxExecArgv, holdBox } = await import("../lib/transport-boxjob.ts");

const cfg = loadConfig(ws);
const pollMs = process.env.LOOM_DISTRO_TEST && process.env.BOX_JOB_POLL_MS ? Number(process.env.BOX_JOB_POLL_MS) : 15_000;
const locks = await holdBox(cfg, name, { who: "box job", purpose: cmd, priority: "other", pollMs, log: (m) => console.log(m) });
console.log(`holding box ${name}; running there`);
const child = spawn(...boxExecArgv(ws, name, cmd), { stdio: ["ignore", "inherit", "inherit"] });
const release = () => locks.release();
for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(sig, () => { release(); child.kill("SIGTERM"); });
child.on("exit", (code, signal) => {
  release();
  console.log(`box ${name}: exit ${code ?? signal}; hold released`);
  process.exit(code ?? 1);
});
