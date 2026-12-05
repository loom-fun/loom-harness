/**
 * Workspace-local tool filter extension (Context-Cleanup Item 3).
 * Disables tools listed in workspace `loom-distro.json` `excludeTools` or `LOOM_EXCLUDE_TOOLS` (`loom-pi --exclude-tools`)
 * for this workspace only, removing both their tool schemas and their promptGuidelines/tool_rules without any global change.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "../lib/config.ts";
import { effectiveExcludeTools, filterActiveTools, shouldDropMultiReviewRules } from "../lib/toolfilter.ts";

export default function (pi: ExtensionAPI) {
  let patterns: string[] = [];

  const apply = (cwd: string) => {
    try {
      const cfg = loadConfig(cwd);
      patterns = effectiveExcludeTools(cfg.excludeTools);
    } catch {
      patterns = effectiveExcludeTools();
    }
    if (!patterns.length) return;
    const active = pi.getActiveTools();
    const { kept, excluded } = filterActiveTools(active, patterns);
    if (excluded.length) pi.setActiveTools(kept);
  };

  pi.on("session_start", (_e, ctx) => {
    apply(ctx.cwd);
  });

  pi.on("before_agent_start", (event: any, ctx) => {
    if (!patterns.length) apply(ctx.cwd);
    if (!patterns.length) return;
    const active = pi.getActiveTools();
    const { kept, excluded } = filterActiveTools(active, patterns);
    if (excluded.length) pi.setActiveTools(kept);
    if (shouldDropMultiReviewRules(patterns) && event?.systemPromptOptions?.sections) {
      delete event.systemPromptOptions.sections.tool_rules;
    }
  });
}
