// The agent's system prompt as structured sections (lib/prompt.ts), and standing rules in their own section.
//
//   node --test test/prompt.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_PROMPT, applyPrompt, loadPrompt, parsePrompt } from "../lib/prompt.ts";

test("the shipped prompt: role is the preamble, method, evidence and tool_usage are sections", () => {
  const p = loadPrompt(DEFAULT_PROMPT)!;
  assert.match(p.preamble, /^You are Neon, a GPU performance engineer/);
  assert.deepEqual(Object.keys(p.sections), ["method", "evidence", "tool_usage"]);
  assert.match(p.sections.tool_usage, /at most 4 exact replacements per edit call/);
  assert.doesNotMatch(p.preamble, /<|>/);
});

test("applied to pi's options: our preamble replaces pi's, pi's tool guidance is kept, standing rules are their own section", () => {
  const o: any = { selectedTools: ["read", "edit"], toolGuidelines: { edit: ["Use edit for precise changes"], write: ["unused"] }, promptGuidelines: ["Be concise"], sections: {} };
  applyPrompt(o, parsePrompt("<role>\nYou optimize.\n</role>\n<method>\nMeasure.\n</method>"), ["Never touch kit/bench.py"]);
  assert.equal(o.customPrompt, "You optimize.");
  assert.equal(o.sections.method, "Measure.");
  assert.equal(o.sections.tool_rules, "- Use edit for precise changes\n- Be concise");
  assert.match(o.sections.standing_rules, /- Never touch kit\/bench\.py$/);
  // A rule removed later removes the section, and nothing else changes.
  applyPrompt(o, parsePrompt("<role>\nYou optimize.\n</role>\n<method>\nMeasure.\n</method>"), []);
  assert.equal(o.sections.standing_rules, undefined);
  assert.equal(o.sections.method, "Measure.");
});

test("without a prompt, only the standing rules are set, and as a section, never as a forced prompt", () => {
  const o: any = { sections: {} };
  applyPrompt(o, undefined, ["rule"]);
  assert.equal(o.customPrompt, undefined);
  assert.match(o.sections.standing_rules, /- rule/);
});

test("the agent's name comes from config (agent.name): two workspaces' agents can differ", async () => {
  const { DEFAULT_PROMPT, loadPrompt } = await import("../lib/prompt.ts");
  assert.match(loadPrompt(DEFAULT_PROMPT)!.preamble, /^You are Neon, /);
  assert.match(loadPrompt(DEFAULT_PROMPT, { agentName: "Neon-Qwen" })!.preamble, /^You are Neon-Qwen, /);
});

test("the recipe line: loom_submit and only the recipe tools this workspace has; no wrapper scripts, no polling, 2-3 queued", async () => {
  const { resolveConfig } = await import("../lib/config.ts");
  const { submitLine } = await import("../lib/prompt.ts");
  const cfgOf = (recipes: Record<string, unknown>) => resolveConfig({ workspace: "/w", submit: { recipes } }, { cwd: "/w", home: "/h" });
  assert.equal(submitLine(cfgOf({})), "");
  const bench = submitLine(cfgOf({ default: { bench: { cmd: "b" } } }));
  assert.match(bench, /^- Recipes: default\. Agents reason, scripts run: a candidate goes through loom_submit/);
  assert.doesNotMatch(bench, /loom_shootout|loom_profile|loom_release/, "only tools this workspace has");
  assert.match(bench, /Do not write per-candidate wrapper, sweep, profile or parse scripts/);
  assert.match(bench, /Do not poll: no job_status loops, gpu status, HALT checks or inbox checks/);
  assert.match(bench, /Keep 2-3 candidates queued/);
  const all = submitLine(cfgOf({ default: { bench: { cmd: "b" }, profile: { cmd: "p" } }, sweep: { kind: "shootout", shootout: { cmd: "m" } }, rel: { kind: "release", release: { steps: [] } } }));
  assert.match(all, /loom_shootout \(sweep: one locked microbench run, ranked; submit the leader\)/);
  assert.match(all, /a profile goes through loom_profile \(you get the hotspot table, not the traces\)/);
  assert.match(all, /a release goes through loom_release \(rel; publishing waits for a person's approval/);
});
