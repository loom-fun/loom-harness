/**
 * Pi extension loaded by the event-driven orchestrator (`pi -ne -e extensions/orchestrator-guard.ts`).
 * Enforces read-only workspace inspection plus bare `loom-pi` subcommands only (lib/orchguard.ts).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { checkOrchestratorTool } from "../lib/orchguard.ts";

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", (event: any) => checkOrchestratorTool(String(event.toolName ?? ""), event.input));
}
