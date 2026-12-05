// Replay every bash command in a trace through the guard, to see what it would block.
//
//   node bench/replay-guard.ts TRACE_DIR [busy|quiet]
//
// "busy" pretends another run owns the GPU (the case the guard exists for). Prints counts by
// rule and the commands blocked, so false positives are easy to spot.

import { Trace } from "../lib/trace.ts";
import { LoopBreaker, checkCommand, needsGpuCheck } from "../lib/guard.ts";

const [dir, mode = "quiet"] = process.argv.slice(2);
const t = new Trace(dir, { session: "replay" });
const busy = mode === "busy";
const state = {
  foreignGpu: busy ? [{ pid: 4242, ppid: 1, etimes: 5400, comm: "loom-serve", args: "" }] : [],
  markerPresent: false,
  maxBashTimeoutS: 900,
};
let total = 0;
const rules = new Map<string, number>();
const shown: string[] = [];
const loops = new LoopBreaker(12);
let loopBlocks = 0;
for (const e of t.events({ type: "tool_call" })) {
  if (e.name !== "bash") continue;
  const art = e.artifact as { sha: string } | undefined;
  let cmd = String(e.preview ?? "");
  if (art) {
    const full = t.readArtifact(art.sha);
    if (full) cmd = (JSON.parse(full).command as string) ?? cmd;
  }
  total++;
  if (loops.record("bash", { command: cmd })) loopBlocks++;
  const d = checkCommand(cmd, state);
  if (d) {
    const key = d.reason.split(/[.:(]/)[0].slice(0, 60);
    rules.set(key, (rules.get(key) ?? 0) + 1);
    if (shown.length < 12) shown.push(`  [${key}] ${cmd.replace(/\s+/g, " ").slice(0, 150)}`);
  }
}
const blocked = [...rules.values()].reduce((a, b) => a + b, 0);
console.log(`${total} bash commands, mode=${mode}: ${blocked} blocked (${((100 * blocked) / total).toFixed(1)}%), loop breaker (limit 12) would fire ${loopBlocks} times`);
for (const [k, v] of [...rules].sort((a, b) => b[1] - a[1])) console.log(`${String(v).padStart(4)}  ${k}`);
console.log(shown.join("\n"));
void needsGpuCheck;
