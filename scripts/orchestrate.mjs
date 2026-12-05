// The event-driven orchestrator loop (lib/orchestrator.ts; docs/redesign-2026-11-25.md F2), run as a job by
// `loom-pi orchestrate`. Each wake-up is one claude -p call; between them it only reads the event log.
//
//   node orchestrate.mjs WORKSPACE

const ws = process.argv[2];
if (!ws) {
  console.error("usage: orchestrate.mjs WORKSPACE");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { dashboard } = await import("../lib/dashboard.ts");
const { orchestrateLoop } = await import("../lib/orchestrator.ts");

const cfg = loadConfig(ws);
if (!cfg.orchestrator.enabled) {
  console.error("the orchestrator is off (orchestrator.enabled)");
  process.exit(1);
}
await orchestrateLoop({ cfg, run: defaultRunner, status: () => dashboard(loadConfig(ws)), log: (s) => console.log(s) });
