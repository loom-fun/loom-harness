/**
 * Keeps a local agent model from spoiling measurements on the machine it shares
 * with the model under test: holds the agent's next LLM request while a GPU job
 * is running, and remembers the last request so a restarted agent server can be
 * warmed with the same prefix. Does nothing when the agent is remote.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { systemProbe } from "../lib/gpu.ts";
import { gate, setLastPayload, traceEmit } from "../lib/shared.ts";
import { withFeature } from "../lib/features.ts";

export default function (piBase: ExtensionAPI) {
  const pi = withFeature("memshare", piBase);
  let local = false;

  pi.on("session_start", (_e, ctx) => {
    local = loadConfig(ctx.cwd).agent.location === "local";
  });

  pi.on("before_provider_request", async (event: any, ctx: any) => {
    if (!local) return undefined;
    setLastPayload(event.payload);
    if (!gate.closed) return undefined;
    const reasons = gate.reasons().join("; ");
    ctx.ui?.setStatus?.("loom-gate", `holding the agent: ${reasons}`);
    const r = await gate.wait(ctx.signal);
    ctx.ui?.setStatus?.("loom-gate", undefined);
    if (r.heldMs > 1000) traceEmit("memshare", { phase: "agent-held", heldS: r.heldMs / 1000, reasons, timedOut: r.timedOut });
    return undefined;
  });

  pi.registerCommand("loom-mem", {
    description: "Show how GPU memory is shared with the agent model",
    handler: async (_args, ctx: any) => {
      const cfg = loadConfig(ctx.cwd);
      const probe = systemProbe(cfg, defaultRunner);
      const avail = probe.memAvailableBytes();
      const lines = [
        `agent: ${cfg.agent.location}${cfg.agent.location === "local" ? ` (port ${cfg.agent.port}; ${cfg.agent.stopCmd ? "cold swap configured" : "no swap command: relies on --parameter_idle_ms"})` : ""}`,
        `MemAvailable: ${avail === undefined ? "?" : (avail / 2 ** 30).toFixed(1)} GiB; headroom required: ${cfg.memory.headroomGiB} GiB`,
        `agent requests held: ${gate.closed ? gate.reasons().join("; ") : "no"}`,
      ];
      ctx.ui.notify(lines.join("\n"), "info");
    },
  });
}
