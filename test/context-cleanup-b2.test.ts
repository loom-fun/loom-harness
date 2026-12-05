// Context-Cleanup Batch 2 (Items 3 & 7): workspace-local tool exclusion & dropping redundant AGENTS.loom.md addendum.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/context-cleanup-b2.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { effectiveExcludeTools, filterActiveTools, shouldDropMultiReviewRules } from "../lib/toolfilter.ts";
import { parseArgs, plan } from "../scripts/launch.mjs";

test("Item 3: filterActiveTools strips exact and wildcard-matched tools and detects multi_review exclusion", () => {
  const all = [
    "read",
    "bash",
    "edit",
    "loom_try",
    "loom_status",
    "loom_microbench",
    "loom_ask_research",
    "clone_block",
    "mcp__lemonade__lemonade_chat",
    "mcp__lemonade__lemonade_omni",
    "multi_review",
    "web_search",
    "subagent",
    "todo",
    "memory_read",
    "memory_write",
  ];
  const patterns = effectiveExcludeTools(
    ["mcp__lemonade__*", "multi_review", "web_search", "subagent", "todo", "memory_read", "memory_write", "loom_microbench", "loom_ask_research"],
    "clone_block",
  );
  const { kept, excluded } = filterActiveTools(all, patterns);
  assert.deepEqual(kept, ["read", "bash", "edit", "loom_try", "loom_status"]);
  assert.equal(excluded.length, 11);
  assert.equal(shouldDropMultiReviewRules(patterns), true);
  assert.equal(shouldDropMultiReviewRules(["todo"]), false);
});

test("Items 3 & 7: launch.mjs supports --exclude-tools and omits AGENTS.loom.md when prompt.appendAgentsLoom is false", () => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "launch-cc2-"));
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ prompt: { appendAgentsLoom: false } }));

  const parsed = parseArgs([ws, "--exclude-tools", "todo,subagent,mcp__lemonade__*"]);
  assert.equal(parsed.excludeTools, "todo,subagent,mcp__lemonade__*");

  const p = plan(parsed, { LOOM_PI_BIN: "/bin/true", PATH: "/usr/bin" }, ws);
  assert.equal(p.env.LOOM_EXCLUDE_TOOLS, "todo,subagent,mcp__lemonade__*");
  assert.equal(p.args.includes("--append-system-prompt"), false, "AGENTS.loom.md must be omitted when appendAgentsLoom=false");

  // Default workspace (no prompt.appendAgentsLoom=false) STILL gets AGENTS.loom.md
  const wsDef = fs.mkdtempSync(path.join(os.tmpdir(), "launch-def-"));
  fs.writeFileSync(path.join(wsDef, "loom-distro.json"), JSON.stringify({}));
  const pDef = plan(parseArgs([wsDef]), { LOOM_PI_BIN: "/bin/true", PATH: "/usr/bin" }, wsDef);
  assert.equal(pDef.args.includes("--append-system-prompt"), true);
});
