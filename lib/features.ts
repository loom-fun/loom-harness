/**
 * Per-feature switches, so each part of the harness can be turned off to measure what it is worth. No published
 * study ablates harness features for kernel optimization, and stacking scaffolding can hurt weaker models.
 *
 * `withFeature(name, pi)` gives an extension a gated view of the pi API: when `features.<name>` is false in
 * loom-distro.json, its event handlers do not run, its tools are deactivated at session start (so they cost no
 * context), and its commands say the feature is off.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadConfig } from "./config.ts";

export const FEATURES = ["trace", "compaction", "memshare", "jobs", "bench", "guard", "editTools", "companions", "supervise"] as const;
export type Feature = (typeof FEATURES)[number];

export function withFeature(feature: Feature, pi: ExtensionAPI): ExtensionAPI {
  let enabled = true;
  const tools: string[] = [];
  // Registered before any of the extension's own handlers, so it decides first.
  pi.on("session_start", (_e: any, ctx: any) => {
    enabled = loadConfig(ctx.cwd).features[feature] !== false;
    if (!enabled && tools.length) {
      const active = (pi as any).getActiveTools?.() as string[] | undefined;
      if (active) {
        const keep = active.filter((n) => !tools.includes(n));
        if (keep.length !== active.length) (pi as any).setActiveTools(keep);
      }
    }
  });
  const off = () => new Error(`the ${feature} feature is turned off (features.${feature} in loom-distro.json)`);
  return new Proxy(pi, {
    get(target, prop) {
      if (prop === "on") {
        return (event: string, handler: (...a: any[]) => unknown) => (target as any).on(event, (...a: any[]) => (enabled ? handler(...a) : undefined));
      }
      if (prop === "registerTool") {
        return (tool: any) => {
          tools.push(tool.name);
          return (target as any).registerTool({ ...tool, execute: (...a: any[]) => (enabled ? tool.execute(...a) : Promise.reject(off())) });
        };
      }
      if (prop === "registerCommand") {
        return (name: string, cmd: any) =>
          (target as any).registerCommand(name, { ...cmd, handler: (args: string, ctx: any) => (enabled ? cmd.handler(args, ctx) : ctx?.ui?.notify?.(off().message, "warning")) });
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}
