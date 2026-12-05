// The gate on the champion itself (lib/championcheck.ts), as a job started at session start when it is due.
//
//   node champion-check.mjs WORKSPACE
//
// Exits 0 on pass or skip, 1 when the champion fails the gate (a champion-failed event is raised).

import * as path from "node:path";

const ws = process.argv[2];
if (!ws) {
  console.error("usage: champion-check.mjs WORKSPACE");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Git } = await import("../lib/git.ts");
const { systemProbe } = await import("../lib/gpu.ts");
const { JobStore } = await import("../lib/jobs.ts");
const { readOwned } = await import("../lib/owned.ts");
const { runChampionCheck } = await import("../lib/championcheck.ts");

const cfg = loadConfig(ws);
const r = await runChampionCheck({
  cfg,
  run: defaultRunner,
  git: new Git(defaultRunner, cfg.workspace, cfg.source),
  probe: systemProbe(cfg, defaultRunner),
  // This job is a job root: servers the gate starts descend from it and are ours.
  owned: () => ({
    pids: new Set(readOwned(cfg.stateDir).map((o) => o.pid)),
    roots: new Set([process.pid, ...new JobStore(path.join(cfg.stateDir, "jobs")).list().filter((j) => j.state === "running").map((j) => j.pid)]),
  }),
});
console.log(`champion check: ${r.status}: ${r.detail}`);
process.exitCode = r.status === "fail" ? 1 : 0;
