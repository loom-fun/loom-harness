/**
 * Records the session and the harness's decisions to the trace store, and gives
 * the user `/loom-trace` to inspect it. Logging only: it never blocks a tool
 * call, edits a result, or changes the prompt.
 */

import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { gatherConditions } from "../lib/conditions.ts";
import { loadConfig } from "../lib/config.ts";
import { Trace } from "../lib/trace.ts";
import { createRecorder } from "../lib/trace-pi.ts";
import { setTrace } from "../lib/shared.ts";
import { withFeature } from "../lib/features.ts";

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("trace", piBase);
  let trace: Trace | undefined;
  let rec: ReturnType<typeof createRecorder> | undefined;

  pi.on("session_start", (event, ctx) => {
    const cfg = loadConfig(ctx.cwd);
    const session = ctx.sessionManager.getSessionId?.() ?? `s${Date.now().toString(36)}`;
    trace = new Trace(cfg.traceDir, { session });
    setTrace(trace);
    rec = createRecorder(trace, () => ({ conditions: gatherConditions({ venv: cfg.venv, skillsDir: cfg.skillsDir }), workspace: cfg.workspace }));
    rec.sessionStart(event, ctx);
  });

  pi.on("input", (event) => {
    rec?.input(event);
  });
  pi.on("turn_end", (event) => {
    rec?.turnEnd(event);
  });
  pi.on("tool_call", (event) => {
    rec?.toolCall(event);
  });
  pi.on("tool_execution_end", (event) => {
    rec?.toolEnd(event);
  });
  pi.on("session_compact", (event) => {
    rec?.compact(event);
  });
  pi.on("model_select", (event) => {
    rec?.model(event);
  });
  pi.on("session_shutdown", () => {
    rec?.shutdown();
  });

  pi.registerCommand("loom-trace", {
    description: "Trace store: /loom-trace [path|summary|prune <days>]",
    handler: async (args, ctx) => {
      if (!trace) return ctx.ui.notify("trace not started", "warning");
      const [sub, arg] = (args ?? "").trim().split(/\s+/);
      if (sub === "prune") {
        const r = trace.prune(Number(arg) || 30);
        return ctx.ui.notify(`pruned ${r.eventFiles} event files, ${r.artifacts} artifacts`, "info");
      }
      if (sub === "summary") {
        const evs = trace.events({ session: trace.session });
        const by: Record<string, number> = {};
        for (const e of evs) by[e.type] = (by[e.type] ?? 0) + 1;
        return ctx.ui.notify(Object.entries(by).map(([k, v]) => `${k}:${v}`).join(" "), "info");
      }
      ctx.ui.notify(`${trace.dir}  (python3 ${path.resolve(import.meta.dirname, "../tools/trace.py")} --dir ${trace.dir} summary)`, "info");
    },
  });
}
