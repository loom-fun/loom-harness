// GPU work on a box through the box's own runner (boxes[].safeRun; lib/boxrun.ts): preflight, the box's queue (the
// harness GPU lock), a detached run, wait (reconnecting), a fault report on a halt. Started by job_start box: NAME as
// an ordinary harness job, so its end wakes the agent. The body is lib/transport-saferun.ts runBoxStep, which
// loom_submit's "safeRun" transport runs too.
//
//   node box-run.mjs WORKSPACE BOX REQUEST.json

import * as fs from "node:fs";

const [ws, boxName, reqFile] = process.argv.slice(2);
if (!ws || !boxName || !reqFile) {
  console.error("usage: box-run.mjs WORKSPACE BOX REQUEST.json");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { runBoxStep } = await import("../lib/transport-saferun.ts");

const cfg = loadConfig(ws);
const req = JSON.parse(fs.readFileSync(reqFile, "utf-8"));
const r = await runBoxStep(cfg, boxName, req, { out: (s) => process.stdout.write(s), err: (s) => process.stderr.write(s) });
process.exit(r.rc);
