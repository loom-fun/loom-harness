// The loom_submit runner (docs/submit.md): drains the queue's recipe items (input.recipe) one at a time through
// lib/submitrun.ts, writing each result for delivery; plain loom_try trials are left to trial-run.mjs. Started as the
// job loom-submit by loom_submit and by the supervisor's runner tick (lib/pause.ts); exits when no recipe item is
// queued, or while the run is paused.
//
//   node submit-run.mjs WORKSPACE

const ws = process.argv[2];
if (!ws) {
  console.error("usage: submit-run.mjs WORKSPACE");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { Git } = await import("../lib/git.ts");
const { Ledger } = await import("../lib/ledger.ts");
const { recoverStale, takeNext } = await import("../lib/queue.ts");
const { holdsWork } = await import("../lib/pause.ts");
const { loadTransports } = await import("../lib/transport.ts");
const { processItem } = await import("../lib/submitrun.ts");

const cfg = loadConfig(ws);
await loadTransports();
for (const t of recoverStale(cfg.stateDir)) console.log(`recovered ${t} left by a previous runner`);
const deps = { cfg, ledger: new Ledger(cfg.ledgerPath), git: new Git(defaultRunner, cfg.submit.repo, cfg.source), log: (s) => process.stdout.write(s) };
for (;;) {
  if (holdsWork(cfg.stateDir)) break;
  const item = takeNext(cfg.stateDir, process.pid, (it) => !!it.input.recipe);
  if (!item) break;
  console.log(`running ${item.frozen.trial} ${item.input.lever} (recipe ${item.input.recipe})`);
  const r = await processItem(deps, item);
  console.log(`${item.frozen.trial}: ${r.status}`);
}
