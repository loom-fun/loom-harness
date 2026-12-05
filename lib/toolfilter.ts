/**
 * Workspace-local tool exclusion filter (Context-Cleanup Item 3).
 * Matches exact tool names or prefix wildcards (e.g. "mcp__lemonade__*").
 * Tools disabled in one workspace stay available everywhere else.
 */

export function matchesToolPattern(toolName: string, pattern: string): boolean {
  const p = pattern.trim();
  if (!p) return false;
  if (p.endsWith("*")) return toolName.startsWith(p.slice(0, -1));
  return toolName === p;
}

export function parseExcludeToolsEnv(val: string | undefined): string[] {
  if (!val) return [];
  return val
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export function effectiveExcludeTools(cfgExcludes?: string[], envVal = process.env.LOOM_EXCLUDE_TOOLS): string[] {
  return [...new Set([...(cfgExcludes ?? []), ...parseExcludeToolsEnv(envVal)])];
}

export function filterActiveTools(activeTools: string[], patterns: string[]): { kept: string[]; excluded: string[] } {
  if (!patterns.length) return { kept: [...activeTools], excluded: [] };
  const kept: string[] = [];
  const excluded: string[] = [];
  for (const name of activeTools) {
    if (patterns.some((p) => matchesToolPattern(name, p))) excluded.push(name);
    else kept.push(name);
  }
  return { kept, excluded };
}

/** True when `multi_review` is excluded so its `tool_rules` prompt section should also be stripped. */
export function shouldDropMultiReviewRules(patterns: string[]): boolean {
  return patterns.some((p) => matchesToolPattern("multi_review", p));
}
