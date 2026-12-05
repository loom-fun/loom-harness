// Edit economy: clone, range replace, failure hints, nudges, and the symbol
// index (which runs python3's ast; no GPU).
//
//   node --test test/edits-symbols.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { cloneBlock, nearestMatch, replaceRange, sizeNudge } from "../lib/edits.ts";
import { defaultRunner } from "../lib/exec.ts";
import { findSymbol, formatMap, indexPython, sliceWithNumbers } from "../lib/symbols.ts";

const SRC = `import os

def emit(cfg, far=False):
    a = 1
    b = "far_merge" if far else "plain"
    return a, b

def other():
    return 2
`;

test("cloneBlock copies a range with substitutions and counts them", () => {
  const dst = "# header\n";
  const r = cloneBlock(SRC, 3, 6, dst, 1, [{ from: "def emit(", to: "def emit_v2(" }, { from: "far", to: "FAR" }]);
  assert.match(r.text, /def emit_v2\(cfg, FAR=False\)/);
  assert.equal(r.insertedAt, 2);
  assert.equal(r.insertedLines, 4);
  assert.deepEqual(r.substitutions.map((s) => s.count), [1, 3]);
  assert.ok(r.text.endsWith("\n"), "trailing newline kept");
  assert.ok(r.text.startsWith("# header\n"));
});

test("a substitution that matches nothing, or the wrong number of times, is an error", () => {
  assert.throws(() => cloneBlock(SRC, 3, 6, "", 0, [{ from: "nonexistent", to: "x" }]), /does not occur/);
  assert.throws(() => cloneBlock(SRC, 3, 6, "", 0, [{ from: "far", to: "x", count: 2 }]), /occurs 3 times, expected 2/);
  assert.throws(() => cloneBlock(SRC, 3, 99, "", 0), /outside the file/);
  assert.throws(() => cloneBlock(SRC, 3, 6, "a\n", 5), /outside the destination/);
});

test("clone cost is the call, not the block", () => {
  const big = Array.from({ length: 800 }, (_, i) => `    line_${i} = ${i}`).join("\n");
  const call = JSON.stringify({ from: { start: 1, end: 800 }, replace: [{ from: "line_0 =", to: "line_zero =" }] });
  const r = cloneBlock(big, 1, 800, "", 0, [{ from: "line_0 =", to: "line_zero =" }]);
  assert.ok(r.text.length > 10_000);
  assert.ok(call.length < 200);
});

test("replaceRange swaps lines and refuses a stale first line", () => {
  const out = replaceRange(SRC, 4, 5, "a = 1", "    a = 2\n    b = 3\n");
  assert.match(out, /def emit\(cfg, far=False\):\n    a = 2\n    b = 3\n    return a, b/);
  assert.throws(() => replaceRange(SRC, 4, 5, "a = 99", "x"), /stale/);
  assert.throws(() => replaceRange(SRC, 4, 50, "a = 1", "x"), /outside the file/);
});

test("nearestMatch points at the first differing line", () => {
  const want = "def emit(cfg, far=False):\n    a = 2\n    b = 'far_merge'";
  const hint = nearestMatch(SRC, want)!;
  assert.match(hint, /lines 3-5 \(1\/3 lines equal\)|lines 3-5 \(2\/3/);
  assert.match(hint, /First difference at line 4/);
  assert.match(hint, /you wrote: +a = 2/);
  assert.match(hint, /file has: +a = 1/);
});

test("nearestMatch recognises a whitespace-only difference", () => {
  const hint = nearestMatch(SRC, "def emit(cfg,  far=False):\n\ta = 1")!;
  assert.match(hint, /except for whitespace/);
});

test("nearestMatch says nothing when nothing resembles it", () => {
  assert.equal(nearestMatch(SRC, "completely\nunrelated"), undefined);
});

test("size nudge appears only over budget and names the cheaper tools", () => {
  assert.equal(sizeNudge("edit", 4000, 8192), undefined);
  assert.match(sizeNudge("edit", 30000, 8192)!, /29 KB.*clone_block.*replace_range/);
  assert.match(sizeNudge("write", 30000, 8192)!, /smaller files/);
});

test("the symbol index uses ast, so IR text at column 0 inside a string does not break ranges", async () => {
  const src = `def gen():
    return """
kernel.def @k() {
  %x = add
}
"""

def after():
    pass

class K:
    def m(self):
        pass
`;
  const r = await indexPython(defaultRunner, src);
  assert.equal(r.error, undefined);
  const by = Object.fromEntries(r.symbols.map((s) => [s.qualified, [s.start, s.end]]));
  assert.deepEqual(by.gen, [1, 6]);
  assert.deepEqual(by.after, [8, 9]);
  assert.deepEqual(by["K.m"], [12, 13]);
});

test("decorators are part of the symbol, a syntax error is reported not thrown", async () => {
  const dec = await indexPython(defaultRunner, "@cache\ndef f():\n    pass\n");
  assert.deepEqual([dec.symbols[0].start, dec.symbols[0].end], [1, 3]);
  const bad = await indexPython(defaultRunner, "def f(:\n");
  assert.match(bad.error!, /line 1/);
});

test("formatMap is compact and findSymbol prefers the qualified name", async () => {
  const r = await indexPython(defaultRunner, SRC);
  assert.match(formatMap(r.symbols), /L3-6 def emit\(cfg, far=False\):/);
  assert.equal(findSymbol(r.symbols, "other")[0].start, 8);
  assert.deepEqual(findSymbol(r.symbols, "nope"), []);
});

test("sliceWithNumbers numbers lines and caps long ranges with a pointer to the rest", () => {
  const text = Array.from({ length: 10 }, (_, i) => `l${i + 1}`).join("\n");
  assert.equal(sliceWithNumbers(text, 2, 3), "2\tl2\n3\tl3");
  assert.match(sliceWithNumbers(text, 1, 10, 3), /more lines; read with offset 4/);
});
