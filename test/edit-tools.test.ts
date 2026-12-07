// The file-level edit tools on real temp files: clone by symbol, syntax-guarded
// writes with rollback, path safety, and failure hints.
//
//   node --test test/edit-tools.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { applyClone, applyReplace, editFailureHint, mapFile, resolveInside, symbolBody } from "../lib/edit-tools.ts";
import { defaultRunner } from "../lib/exec.ts";
import { tmp } from "./helpers.ts";

const GEN = `import os

def emit_flash2(cfg, far_merge=False):
    parts = []
    if far_merge:
        parts.append("far")
    parts.append("""
kernel.def @flash2() {
  %x = add
}
""")
    return parts

def tail():
    return 1
`;

function ws(files: Record<string, string>) {
  const dir = tmp("ed-");
  for (const [n, c] of Object.entries(files)) fs.writeFileSync(path.join(dir, n), c);
  return dir;
}

test("cloning a function by symbol into a new file with substitutions", async () => {
  const dir = ws({ "gen.py": GEN });
  const msg = await applyClone(defaultRunner, dir, {
    from: { path: "gen.py", symbol: "emit_flash2" },
    to: { path: "gen_v2.py" },
    replace: [{ from: "def emit_flash2(", to: "def emit_flash2_v2(" }, { from: "far_merge", to: "near_merge" }],
  });
  assert.match(msg, /Cloned gen\.py L3-12 into gen_v2\.py at L1-10 \(10 lines; substituted .*\)\. Syntax OK\./);
  const out = fs.readFileSync(path.join(dir, "gen_v2.py"), "utf-8");
  assert.match(out, /def emit_flash2_v2\(cfg, near_merge=False\)/);
  assert.match(out, /kernel\.def @flash2\(\) \{/, "column-0 IR text is copied intact");
  assert.ok(out.endsWith("\n"));
});

test("cloning after a symbol in an existing file lands after its end line", async () => {
  const dir = ws({ "gen.py": GEN, "other.py": "def a():\n    pass\n\ndef z():\n    pass\n" });
  await applyClone(defaultRunner, dir, { from: { path: "gen.py", symbol: "tail" }, to: { path: "other.py", afterSymbol: "a" }, replace: [{ from: "tail", to: "tail2" }] });
  const out = fs.readFileSync(path.join(dir, "other.py"), "utf-8");
  assert.ok(out.indexOf("def tail2") > out.indexOf("def a()") && out.indexOf("def tail2") < out.indexOf("def z()"));
});

test("a clone that would produce invalid Python is rolled back", async () => {
  const dir = ws({ "gen.py": GEN, "dst.py": "x = 1\n" });
  await assert.rejects(
    applyClone(defaultRunner, dir, { from: { path: "gen.py", symbol: "tail" }, to: { path: "dst.py", append: true }, replace: [{ from: "return 1", to: "return (" }] }),
    /not valid Python/,
  );
  assert.equal(fs.readFileSync(path.join(dir, "dst.py"), "utf-8"), "x = 1\n");
});

test("a new file that would be invalid is not left behind", async () => {
  const dir = ws({ "gen.py": GEN });
  await assert.rejects(applyClone(defaultRunner, dir, { from: { path: "gen.py", symbol: "tail" }, to: { path: "new.py" }, replace: [{ from: "return 1", to: "return (" }] }), /not valid Python/);
  assert.equal(fs.existsSync(path.join(dir, "new.py")), false);
});

test("paths outside the workspace are refused", async () => {
  const dir = ws({ "gen.py": GEN });
  assert.throws(() => resolveInside(dir, "../etc/passwd"), /outside the workspace/);
  assert.throws(() => resolveInside(dir, "/etc/passwd"), /outside the workspace/);
  await assert.rejects(applyClone(defaultRunner, dir, { from: { path: "gen.py", symbol: "tail" }, to: { path: "../x.py" } }), /outside the workspace/);
});

test("replace_range edits by line numbers, guards staleness, and rolls back bad syntax", async () => {
  const dir = ws({ "gen.py": GEN });
  const msg = await applyReplace(defaultRunner, dir, { path: "gen.py", start: 14, end: 15, expectFirstLine: "def tail():", newText: "def tail():\n    return 2\n" });
  assert.match(msg, /Replaced gen\.py L14-15 \(2 lines\) with 2 lines\. Syntax OK/);
  assert.match(fs.readFileSync(path.join(dir, "gen.py"), "utf-8"), /return 2/);
  await assert.rejects(applyReplace(defaultRunner, dir, { path: "gen.py", start: 14, end: 15, expectFirstLine: "def nope():", newText: "x" }), /stale/);
  const before = fs.readFileSync(path.join(dir, "gen.py"), "utf-8");
  await assert.rejects(applyReplace(defaultRunner, dir, { path: "gen.py", start: 14, end: 15, expectFirstLine: "def tail():", newText: "def tail(:\n" }), /not valid Python/);
  assert.equal(fs.readFileSync(path.join(dir, "gen.py"), "utf-8"), before);
});

test("map and symbol read a function without the rest of the file", async () => {
  const dir = ws({ "gen.py": GEN });
  assert.match(await mapFile(defaultRunner, dir, "gen.py"), /L3-12 def emit_flash2\(cfg, far_merge=False\):/);
  const body = await symbolBody(defaultRunner, dir, "gen.py", "emit_flash2");
  assert.match(body, /^gen\.py emit_flash2 L3-12\n3\tdef emit_flash2/);
  assert.ok(!body.includes("def tail"));
  await assert.rejects(symbolBody(defaultRunner, dir, "gen.py", "missing"), /no symbol missing/);
});

test("a failed edit gets the nearest-match hint from the file as it is now", () => {
  const dir = ws({ "gen.py": GEN });
  const input = { path: "gen.py", edits: [{ oldText: "def tail():\n    return 99" }] };
  const hint = editFailureHint(dir, input, "Could not find edits[0] in gen.py. The oldText must match exactly");
  assert.match(hint!, /First difference at line 15/);
  assert.match(hint!, /return 99/);
  assert.match(editFailureHint(dir, input, "Found 8 occurrences of edits[0] in gen.py. Each oldText must be unique")!, /distinctive neighbouring line/);
  assert.equal(editFailureHint(dir, { path: "gen.py" }, "Could not find edits[0]"), undefined);
});

test("an edit call with up to four replacements goes through; a longer batch is refused with what to do instead", async () => {
  const { multiEditDenial } = await import("../lib/edits.ts");
  const edits = (n: number) => Array.from({ length: n }, (_, i) => ({ oldText: `x${i}`, newText: `y${i}` }));
  assert.equal(multiEditDenial({ path: "a.py", edits: edits(1) }), undefined);
  assert.equal(multiEditDenial({ path: "a.py", edits: edits(4) }), undefined, "a few replacements cost less than a refused turn");
  assert.equal(multiEditDenial({ path: "a.py", oldText: "x", newText: "y" }), undefined, "the single-replacement shape");
  const handlers = new Map<string, (e: any) => any>();
  const pi: any = { on: (e: string, fn: any) => handlers.set(e, fn), registerTool() {}, registerCommand() {} };
  (await import("../extensions/edit-economy.ts")).default(pi);
  assert.equal(handlers.get("tool_call")!({ toolName: "edit", input: { path: "a.py", edits: edits(2) } }), undefined);
  const r = handlers.get("tool_call")!({ toolName: "edit", input: { path: "a.py", edits: edits(6) } });
  assert.equal(r.block, true);
  assert.match(r.reason, /At most 4 replacements per edit call: this one has 6.*Split them into calls of 4 or fewer/);
  assert.equal(handlers.get("tool_call")!({ toolName: "write", input: { path: "a.py", content: "" } }), undefined);
});
