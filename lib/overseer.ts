/**
 * A Claude Code overseer's state across compaction (docs/supervision.md, "Overseer state").
 *
 * An overseer's context grew to ~970k before it compacted, and 80% of its spend was re-reading it (2026-12-06..10).
 * With a smaller auto-compact window it compacts often, so what it must not forget (user rules, pending decisions,
 * merge state) lives in OVERSEER_STATE.md, and a Claude Code SessionStart hook (source "compact" or "resume") prints it
 * back into context. `loom-pi overseer install-hooks DIR` prints the hook to add to DIR/.claude/settings.json; it never
 * writes the file. Overseers that share a folder each name their own files in $LOOM_OVERSEER_STATE
 * (`loom-pi pane new --kind claude --state FILE`), which the hook reads first.
 */

import * as path from "node:path";

/** The text that marks the harness's hook in a settings file, so a second install replaces it instead of adding one. */
export const HOOK_MARK = "LOOM_OVERSEER_STATE";

/** The hook's shell command: each file of $LOOM_OVERSEER_STATE (colon-separated), else of `files`, that exists. */
export function hookCommand(files: string[]): string {
  const fallback = files.map((f) => f.replace(/[:"$`\\]/g, "")).join(":");
  return `IFS=:; for f in \${${HOOK_MARK}:-${fallback}}; do [ -f "$f" ] && { echo "=== $f (re-read after compaction or resume)"; cat "$f"; }; done; true`;
}

/** The settings fragment: a SessionStart hook on compact and resume (Claude Code's sources: startup, resume, clear, compact, fork). */
export function hookSnippet(files: string[]) {
  return { hooks: { SessionStart: [{ matcher: "compact|resume", hooks: [{ type: "command", command: hookCommand(files) }] }] } };
}

const isOurs = (entry: any) => JSON.stringify(entry ?? {}).includes(HOOK_MARK);

/** `settings` with the hook added (an earlier one of ours replaced); every other key and hook is kept as it was. */
export function mergeHooks(settings: any, files: string[]): any {
  const out = { ...(settings ?? {}) };
  const hooks = { ...(out.hooks ?? {}) };
  hooks.SessionStart = [...(Array.isArray(hooks.SessionStart) ? hooks.SessionStart.filter((e: any) => !isOurs(e)) : []), ...hookSnippet(files).hooks.SessionStart];
  out.hooks = hooks;
  return out;
}

/** What `loom-pi overseer install-hooks DIR` prints: where, the fragment, and the merged file when one exists. */
export function installHooksText(dir: string, files: string[], existing: string | undefined): string[] {
  const abs = files.map((f) => path.resolve(dir, f));
  const file = path.join(dir, ".claude", "settings.json");
  const lines = [
    `# loom-pi overseer install-hooks: nothing was written. Add this to ${file}:`,
    JSON.stringify(hookSnippet(abs), null, 2),
    `# It prints ${abs.join(", ")} (or the files in $${HOOK_MARK}, colon-separated) into the context after a compaction or resume.`,
  ];
  if (existing === undefined) return [...lines, `# ${file} does not exist yet: the fragment above is the whole file.`];
  let parsed: any;
  try {
    parsed = JSON.parse(existing);
  } catch (e) {
    return [...lines, `# ${file} is not valid JSON (${(e as Error).message}); merge by hand.`];
  }
  return [...lines, `# ${file} exists; merged, it would read:`, JSON.stringify(mergeHooks(parsed, abs), null, 2)];
}
