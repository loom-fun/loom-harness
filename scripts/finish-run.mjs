// loom_finish as a background job (jobs.asyncFinish): run the finish stages (commands.finish) on the champion frozen
// when loom_finish was called, and print the summary last; the job's end wakes the worker with it (extensions/jobs.ts).
// The champion's package is held in pkgsInUse meanwhile, so a newer keep's package cleanup cannot remove it.
//
//   node finish-run.mjs WORKSPACE LABEL PKG [--resume] [--supersede]
//
// --resume: the leading stages that passed in this package's latest run are not run again (lib/status.ts loomFinish).

import * as path from "node:path";

const [ws, label, pkg] = process.argv.slice(2).filter((a) => a !== "--resume" && a !== "--supersede");
const resume = process.argv.includes("--resume");
// --supersede (autoRelease's finish): stop, unrun, if the champion changes while this waits for the GPU. Without it (a
// loom_finish the agent called) the frozen champion is finished whatever was kept meanwhile.
const supersede = process.argv.includes("--supersede");
if (!ws || !label || !pkg) {
  console.error("usage: finish-run.mjs WORKSPACE LABEL PKG");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Ledger } = await import("../lib/ledger.ts");
const { loomFinish } = await import("../lib/status.ts");
const { updateState } = await import("../lib/state.ts");
const { pinPackage, unpinPackage } = await import("../lib/pkgpin.ts");

const cfg = loadConfig(ws);
const KEY = "finish";
const PIN_OWNER = `finish-${label}`;
pinPackage(cfg.stateDir, pkg, PIN_OWNER);
updateState(cfg.stateDir, (s) => {
  s.pkgsInUse = { ...(s.pkgsInUse ?? {}), [KEY]: [path.basename(pkg)] };
});
// The finish gates run on this machine's GPU: hold its lock (gpuLocks.enabled) at "release" priority, after trials and
// before maintenance, so they never overlap a timed trial.
// A finish for a champion that changed while it waited is stale: it stops (exit 0, no ledger row) and the autoRelease
// tick starts one for the current champion.
const { finishSuperseded } = await import("../lib/autorelease.ts");
const stale = () => {
  if (!supersede) return false;
  const why = finishSuperseded(cfg.stateDir, label, pkg);
  if (!why) return false;
  console.log(`finish of ${label} superseded while waiting: ${why}; not run`);
  updateState(cfg.stateDir, (s) => {
    delete s.pkgsInUse?.[KEY];
  });
  return true;
};
const watch = setInterval(() => stale() && process.exit(0), 30_000);
let gpu;
let onBox;
if (cfg.gpuLocks?.enabled && supersede && cfg.autoRelease.finishBoxes?.boxes?.length) {
  // autoRelease's finish may take a free box when a trial holds the local GPU too long (lib/finishbox.ts).
  const { acquireFinishGpu } = await import("../lib/finishbox.ts");
  gpu = await acquireFinishGpu(cfg, { who: "finish", purpose: `finish ${label}`, priority: "release", timing: true }, { run: defaultRunner, stale, onWait: (why) => console.log(`waiting for GPU local: ${why}`) });
  if (!gpu) process.exit(0);
  if (gpu.gpu !== "local") {
    onBox = gpu.gpu;
    console.log(`the local GPU was held too long: the finish's GPU stages run on ${onBox}`);
  }
} else if (cfg.gpuLocks?.enabled) {
  const { acquire } = await import("../lib/gpulock.ts");
  gpu = await acquire(cfg.stateDir, "local", { who: "finish", purpose: `finish ${label}`, priority: "release", timing: true }, { share: cfg.gpuLocks.share, maxWaitMin: cfg.gpuLocks.maxWaitMin, pollMs: 5000, onWait: (why) => console.log(`waiting for GPU local: ${why}`) });
}
clearInterval(watch);
if (stale()) {
  gpu?.release?.();
  process.exit(0);
}
let ok = false;
try {
  console.log(`finish on champion ${label} (${path.basename(pkg)}): ${Object.keys(cfg.commands.finish ?? {}).join(", ") || "no stages"}`);
  const r = await loomFinish(cfg, defaultRunner, new Ledger(cfg.ledgerPath), Date.now, { label, pkg }, { resume, box: onBox });
  ok = r.ok;
  console.log(`\n${r.summary}`);
} finally {
  gpu?.release?.();
  unpinPackage(cfg.stateDir, PIN_OWNER);
  updateState(cfg.stateDir, (s) => {
    delete s.pkgsInUse?.[KEY];
  });
}
process.exit(ok ? 0 : 1);
