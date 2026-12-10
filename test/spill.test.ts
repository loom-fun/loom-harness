// Spilling large tool results to disk (lib/spill.ts, extensions/spill.ts). No LLM.
//
//   node --test test/spill.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import spill from "../extensions/spill.ts";
import { spillResult } from "../lib/spill.ts";
import { tmp } from "./helpers.ts";

const C = { enabled: true, maxChars: 16_000, readMaxChars: 32_000, headChars: 6000, tailChars: 6000, errorLines: 40 };
const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join("\n");

test("a large bash result keeps its head, the error lines from the middle and its tail; the full text is on disk", () => {
  const dir = tmp("spill-");
  const text = lines(2000, (i) => (i === 1000 ? "kernel_moe.cpp:41: error: use of undeclared identifier 'tile'" : `step ${i} ok`));
  const out = spillResult({ toolName: "bash", toolCallId: "call_1", content: [{ type: "text", text }] }, dir, C)!;
  const kept = out[0].text;
  assert.ok(kept.length < 16_000);
  assert.ok(kept.startsWith("step 0 ok\nstep 1 ok"));
  assert.ok(kept.endsWith("step 1999 ok"));
  assert.match(kept, /characters omitted; 1 error line from them follow\. Full output: (\S+\.txt)/);
  assert.match(kept, /error: use of undeclared identifier 'tile'/);
  const file = kept.match(/Full output: (\S+\.txt)/)![1];
  assert.equal(fs.readFileSync(file, "utf-8"), text);
  assert.ok(!/step 5\d\d ok\nstep/.test(kept.split("[... end of error lines]")[0].slice(6000)), "the middle is not kept");
});

test("small results, mid-size reads, edits, non-text results and a disabled spill are left alone", () => {
  const dir = tmp("spill-");
  const big = "x".repeat(20_000);
  assert.equal(spillResult({ toolName: "bash", toolCallId: "a", content: [{ type: "text", text: "short" }] }, dir, C), undefined);
  assert.equal(spillResult({ toolName: "read", toolCallId: "b", input: { path: "gen.py" }, content: [{ type: "text", text: big }] }, dir, C), undefined, "source up to readMaxChars");
  assert.equal(spillResult({ toolName: "edit", toolCallId: "c", content: [{ type: "text", text: big }] }, dir, C), undefined);
  assert.equal(spillResult({ toolName: "bash", toolCallId: "d", content: [{ type: "text", text: big }, { type: "image" }] }, dir, C), undefined);
  assert.equal(spillResult({ toolName: "bash", toolCallId: "e", content: [{ type: "text", text: big }] }, dir, { ...C, enabled: false }), undefined);
  assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).length, 0);
});

test("the extension spills through pi's tool_result hook into the workspace state directory", async () => {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", spill: { maxChars: 1000, headChars: 200, tailChars: 200 } }));
  const handlers: Record<string, Function> = {};
  spill({ on: (e: string, fn: Function) => (handlers[e] = fn) } as any);
  handlers.session_start({}, { cwd: ws });
  const r = handlers.tool_result({ toolName: "web_extract", toolCallId: "w1", content: [{ type: "text", text: lines(300, (i) => `line ${i}`) }] }, { cwd: ws });
  assert.match(r.content[0].text, /^line 0\n[\s\S]*Full output: .*\.loom-distro\/spill\/.*web_extract-w1\.txt[\s\S]*line 299$/);
  assert.equal(handlers.tool_result({ toolName: "bash", toolCallId: "b1", content: [{ type: "text", text: "ok" }] }, { cwd: ws }), undefined);
});

test("a whole-file read over readMaxChars (logs and data over maxChars) keeps head and tail and names the file; a ranged read never", () => {
  const dir = tmp("spill-");
  const src = lines(3000, (i) => `def f${i}(): return ${i}`);
  const out = spillResult({ toolName: "read", toolCallId: "r", input: { path: "kit/gen.py" }, content: [{ type: "text", text: src }] }, dir, C)!;
  assert.ok(out[0].text.length < 16_000);
  assert.match(out[0].text, /characters in all; for a function use loom_symbol, for an outline loom_map\. The file: kit\/gen\.py \(read it with offset\/limit/);
  assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).length, 0, "nothing copied: the file is on disk");
  assert.equal(spillResult({ toolName: "read", toolCallId: "r", input: { path: "kit/gen.py", offset: 1, limit: 3000 }, content: [{ type: "text", text: src }] }, dir, C), undefined);
  const log = "x".repeat(20_000);
  assert.ok(spillResult({ toolName: "read", toolCallId: "l", input: { path: "run/bench.log" }, content: [{ type: "text", text: log }] }, dir, C));
});
