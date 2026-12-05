// A stand-in for `pi --mode json`: emits JSON events according to FAKE_PI_PLAN, a JSON list with one entry
// per invocation: {tools: n, text: "...", stop: "stop"|"length", hang: bool}. The invocation number is kept
// in FAKE_PI_COUNTER, and the arguments each invocation received are appended to FAKE_PI_ARGS.
import * as fs from "node:fs";

const plan = JSON.parse(process.env.FAKE_PI_PLAN);
const counterFile = process.env.FAKE_PI_COUNTER;
const n = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf-8")) : 0;
fs.writeFileSync(counterFile, String(n + 1));
fs.appendFileSync(process.env.FAKE_PI_ARGS, JSON.stringify(process.argv.slice(2)) + "\n");
const step = plan[Math.min(n, plan.length - 1)];
const out = (o) => process.stdout.write(JSON.stringify(o) + "\n");
if (step.hang) setInterval(() => {}, 1000);
else {
  for (let i = 0; i < (step.tools ?? 0); i++) out({ type: "tool_execution_start", toolName: "bash", args: { command: `echo ${i}` } });
  out({ type: "message_end", message: { role: "assistant", stopReason: step.stop ?? "stop", usage: { output: 100 }, content: [{ type: "text", text: step.text ?? "" }] } });
}
