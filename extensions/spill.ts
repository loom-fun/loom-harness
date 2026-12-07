/**
 * Spill large tool results to disk (lib/spill.ts, `spill` in loom-distro.json): over spill.maxChars the agent gets the
 * head, the error lines and the tail, and the path of the full output. Last in the manifest, so it sees the result
 * after every other extension's notes.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as path from "node:path";
import { type LoomConfig, loadConfig } from "../lib/config.ts";
import { traceEmit } from "../lib/shared.ts";
import { spillResult } from "../lib/spill.ts";

export default function (pi: ExtensionAPI) {
  let cfg: LoomConfig | undefined;
  pi.on("session_start", (_e: any, ctx: any) => {
    cfg = loadConfig(ctx.cwd);
  });
  pi.on("tool_result", (event: any, ctx: any) => {
    const c = cfg ?? loadConfig(ctx.cwd);
    const before = (event.content ?? []).reduce((n: number, p: any) => n + (p?.text?.length ?? 0), 0);
    const content = spillResult(event, path.join(c.stateDir, "spill"), c.spill);
    if (!content) return undefined;
    traceEmit("spill", { tool: event.toolName, chars: before, kept: content[0].text.length });
    return { content };
  });
}
