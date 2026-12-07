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
