// Research rounds on a schedule (lib/researchround.ts; docs/redesign-2026-11-25.md F3), run as a job by
// `loom-pi research`. A round runs every researchRounds.everyH hours, or when a question is waiting.
//
//   node research-rounds.mjs WORKSPACE

const ws = process.argv[2];
if (!ws) {
  console.error("usage: research-rounds.mjs WORKSPACE");
  process.exit(2);
}
const { loadConfig } = await import("../lib/config.ts");
const { defaultRunner } = await import("../lib/exec.ts");
const { roundLoop } = await import("../lib/researchround.ts");

const cfg = loadConfig(ws);
if (!cfg.researchRounds.enabled) {
  console.error("research rounds are off (researchRounds.enabled)");
  process.exit(1);
}
await roundLoop({ cfg, run: defaultRunner, log: (s) => console.log(s) });
