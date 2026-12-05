// Orchestrator pi tool guard (lib/orchguard.ts) and workspace memory loader (lib/workspacemem.ts).
//
//   node --test test/orchguard.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { checkOrchestratorTool, parseSingleCommand } from "../lib/orchguard.ts";
import { linkedMemoryFiles, readWorkspaceMemory, workspaceMemorySlug } from "../lib/workspacemem.ts";
import { tmp } from "./helpers.ts";

test("orchestrator guard: allows read-only tools and single bare loom-pi subcommands, including quoted punctuation", () => {
  for (const tool of ["read", "grep", "find", "ls"]) {
    assert.equal(checkOrchestratorTool(tool, { path: "AGENTS.md" }), undefined);
  }
  const ok = [
    'loom-pi tell --now "Continue from your last handoff note; prepare and submit the next candidate; keep the GPUs fed."',
    "loom-pi queue add 'Expert-parallel verify' --goal 'Keep rows in MALL' --metric dec_tps",
    "loom-pi status",
    "loom-pi events --from 12",
    "loom-pi approve t30 --by orchestrator",
    "loom-pi decline t3 --by orchestrator",
    "loom-pi release dev",
  ];
  for (const command of ok) {
    assert.equal(checkOrchestratorTool("bash", { command }), undefined, command);
  }
});

test("orchestrator guard: blocks release main, other loom-pi subcommands, shell chaining, non-loom-pi binaries, edit/write, and credentials", () => {
  const badBash = [
    "loom-pi release main",
    "loom-pi release main --approved",
    "loom-pi reload --now",
    "loom-pi gpu lock local --purpose x",
    "loom-pi status && rm -rf /tmp/x",
    "loom-pi status; cat /etc/passwd",
    "loom-pi status | head",
    "loom-pi tell $(whoami)",
    'loom-pi tell "hi `id`"',
    'loom-pi tell "hi $(id)"',
    "loom-pi status > /tmp/out",
    "loom-pi status\nwhoami",
    "/bin/sh -c 'loom-pi status'",
    "FOO=1 loom-pi status",
    "git status",
    "loom-pi tell $HF_TOKEN",
    "loom-pi tell ~/.config/hf-writer/token",
  ];
  for (const command of badBash) {
    const r = checkOrchestratorTool("bash", { command });
    assert.equal(r?.block, true, `expected block for: ${command}`);
  }
  assert.equal(checkOrchestratorTool("edit", { path: "kit/gen.py" })?.block, true);
  assert.equal(checkOrchestratorTool("write", { path: "x.py" })?.block, true);
  assert.equal(checkOrchestratorTool("read", { path: "/home/u/.config/hf-writer/token" })?.block, true);
  assert.equal(checkOrchestratorTool("read", { path: "/w/.env" })?.block, true);
  assert.ok("error" in parseSingleCommand('loom-pi tell "unclosed'));
});

test("workspace memory: reads MEMORY.md and its linked .md files, strips frontmatter, ignores traversal, labels as background", () => {
  const dir = tmp("mem-");
  const ws = tmp("ws-");
  assert.equal(readWorkspaceMemory(ws, { dir }), "", "absent MEMORY.md returns empty string");
  assert.equal(workspaceMemorySlug("/home/u/Projects/loom/work/qwen36"), "-home-u-Projects-loom-work-qwen36");

  fs.writeFileSync(
    path.join(dir, "MEMORY.md"),
    [
      "- [Rule one](rule-one.md) — important rule",
      "- [Escape](../secret.md) — traversal ignored",
      "- [Missing](missing.md) — absent file skipped",
      "- [Rule one dup](rule-one.md) — deduplicated",
      "- [Rule two](./rule-two.md) — second rule",
    ].join("\n"),
  );
  fs.writeFileSync(path.join(dir, "rule-one.md"), "---\nname: rule-one\ntype: user\n---\n\nAlways check exact parity.\n");
  fs.writeFileSync(path.join(dir, "rule-two.md"), "Never touch main without approval.\n");

  assert.deepEqual(linkedMemoryFiles(fs.readFileSync(path.join(dir, "MEMORY.md"), "utf-8")), ["rule-one.md", "missing.md", "rule-two.md"]);

  const out = readWorkspaceMemory(ws, { dir });
  assert.match(out, /^# Workspace memory \(background — may be stale; verify against current files and ledger\)/);
  assert.match(out, /## MEMORY\.md\n- \[Rule one\]\(rule-one\.md\)/);
  assert.match(out, /## rule-one\.md\nAlways check exact parity\./);
  assert.doesNotMatch(out, /name: rule-one/, "frontmatter stripped");
  assert.match(out, /## rule-two\.md\nNever touch main without approval\./);
  assert.doesNotMatch(out, /secret\.md.*## /);
});
