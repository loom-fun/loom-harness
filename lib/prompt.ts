/**
 * The agent's system prompt, as structured sections (pi's systemPromptOptions), instead of pi's generic coding-
 * assistant preamble and its pi-docs block. Static: no live state, so the cached prefix survives every turn.
 *
 * The prompt file holds <name>...</name> sections; <role> becomes the untagged preamble (pi's customPrompt, which also
 * drops pi's own tools, rules and docs sections), the others become named sections. pi's per-tool guideline bullets
 * are kept as a tool_rules section. Standing rules from the user get their own section, so adding one patches only
 * that section (pi diffs sections) instead of forcing a whole new prompt, a cache miss on every change.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { HARNESS_ROOT, type LoomConfig } from "./config.ts";
import { submitRecipes } from "./recipe.ts";

export interface PromptSections {
  preamble: string;
  sections: Record<string, string>;
}

/** Parse <name>...</name> blocks; <role> (or text outside any block) is the preamble. */
export function parsePrompt(text: string): PromptSections {
  const sections: Record<string, string> = {};
  let preamble = "";
  for (const m of text.matchAll(/<([a-z_][a-z0-9_]*)>\n?([\s\S]*?)\n?<\/\1>/g)) {
    if (m[1] === "role") preamble = m[2].trim();
    else sections[m[1]] = m[2].trim();
  }
  if (!preamble) preamble = text.replace(/<([a-z_][a-z0-9_]*)>[\s\S]*?<\/\1>/g, "").trim();
  return { preamble, sections };
}

export const DEFAULT_PROMPT = path.join(HARNESS_ROOT, "prompts", "system.md");

/** The prompt file with its placeholders filled ({agentName}: config agent.name, default Neon). */
export function loadPrompt(file: string, vars: { agentName?: string } = {}): PromptSections | undefined {
  try {
    const p = parsePrompt(fs.readFileSync(file, "utf-8").replace(/\{agentName\}/g, vars.agentName ?? "Neon"));
    return p.preamble ? p : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The harness's limits, from loom-distro.json and this machine's calibration, so prose rules cannot contradict the
 * config (the Inkling AGENTS.md said 2 trials in flight while the config allowed 4, and quoted an old noise floor).
 */
export function limitsSection(cfg: LoomConfig, floors: Record<string, number>): string {
  const fl = Object.entries(floors);
  return [
    `- Trials in flight: at most ${cfg.trial.maxInFlight}; submit says when the queue is full.`,
    `- Noise floor: ${cfg.noiseFloorPct}% configured${fl.length ? `; this machine resolves ${fl.slice(0, 4).map(([k, v]) => `${k} ${v.toFixed(2)}%`).join(", ")}` : " (not calibrated)"}. A change below that is the minimum detectable effect: stack exact ones (exact: true).`,
    `- Stack: parked exact changes are measured together once their estimates reach ${cfg.stack.triggerMdes}x the MDE.`,
    `- Lever goals: an opportunity bound of ${cfg.opportunity.goalPct}% or more is a queue goal, closed only with the trials that measured it.`,
    cfg.measure.guards.length ? `- Guards (not worse than): ${cfg.measure.guards.map((g) => `${g.name} ${g.marginPct}%`).join(", ")}; uncertain ones get up to ${cfg.measure.guardMaxPairs} pairs.` : "",
    submitLine(cfg),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * With loom_submit recipes (docs/submit.md): the lane submits candidates instead of assembling runs by hand, and the
 * other recipe tools (shootout, profile, release) replace the job_start scripts it would write for them. Agents reason,
 * scripts run: the lane edits, proposes and reads; the harness stages, queues, measures, decides, records and waits.
 */
export function submitLine(cfg: LoomConfig): string {
  const all = submitRecipes(cfg);
  const names = Object.keys(all);
  if (!names.length) return "";
  const kind = (k: string) => names.filter((n) => (k === "bench" ? !all[n].kind || all[n].kind === "bench" : all[n].kind === k));
  const bench = kind("bench");
  const shoot = kind("shootout");
  const rel = kind("release");
  const prof = names.filter((n) => !!(all[n].profile as { cmd?: string } | undefined)?.cmd);
  const uses = [
    bench.length ? "a candidate goes through loom_submit (one call: the harness stages, builds, benches in pairs, gates, decides and records; infra failures are retried without you)" : "",
    shoot.length ? `variants of one idea (tile sizes, knob sets) go through loom_shootout (${shoot.join(", ")}: one locked microbench run, ranked; submit the leader)` : "",
    prof.length ? "a profile goes through loom_profile (you get the hotspot table, not the traces)" : "",
    rel.length ? `a release goes through loom_release (${rel.join(", ")}; publishing waits for a person's approval, never ask for it by hand)` : "",
  ].filter(Boolean);
  return [
    `- Recipes: ${names.join(", ")}. Agents reason, scripts run: ${uses.join("; ")}.`,
    "  Do not write per-candidate wrapper, sweep, profile or parse scripts for what a recipe covers, and do not assemble its runs with job_start; job_start is for work no recipe covers (bisects, one-off probes).",
    "  Do not poll: no job_status loops, gpu status, HALT checks or inbox checks while candidates run. Each verdict wakes you, says how long it waited for the lock, and carries the mail that came meanwhile.",
    `  ${bench.length ? "Keep 2-3 candidates queued: while one measures, prepare and submit the next." : "Keep the queue busy: prepare the next while one runs."}`,
  ].join("\n");
}

/** The pieces of pi's options this touches (pi's BuildSystemPromptOptions). */
export interface PromptOptions {
  customPrompt?: string;
  selectedTools?: string[];
  toolGuidelines?: Record<string, string[]>;
  promptGuidelines?: string[];
  sections?: Record<string, string>;
}

/**
 * Apply the prompt and the standing rules to pi's options, in place. Without a prompt only the standing rules are
 * set, as their own section.
 */
export function applyPrompt(o: PromptOptions, prompt: PromptSections | undefined, rules: string[], limits?: string): void {
  o.sections ??= {};
  if (prompt) {
    // customPrompt drops pi's rules section: keep its per-tool guidance.
    const bullets = [...(o.selectedTools ?? []).flatMap((t) => o.toolGuidelines?.[t] ?? []), ...(o.promptGuidelines ?? [])];
    o.customPrompt = prompt.preamble;
    for (const [k, v] of Object.entries(prompt.sections)) o.sections[k] = v;
    if (bullets.length) o.sections.tool_rules = bullets.map((b) => `- ${b}`).join("\n");
  }
  // Late sections change most: the limits after a calibration, the rules at a compaction. Last keeps the prefix cached.
  delete o.sections.limits;
  if (limits) o.sections.limits = limits;
  delete o.sections.standing_rules;
  if (rules.length) o.sections.standing_rules = `Standing rules from the user (added during the run; they stay in force):\n${rules.map((r) => `- ${r}`).join("\n")}`;
}
