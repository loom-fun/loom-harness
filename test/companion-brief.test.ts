// Companion briefs: built from named files and symbols, redacted, bounded.
//
//   node --test test/companion-brief.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { buildBrief } from "../lib/companion.ts";
import { defaultRunner } from "../lib/exec.ts";
import { tmp } from "./helpers.ts";

function ws() {
  const dir = tmp("cons-");
  fs.writeFileSync(path.join(dir, "k.py"), "def head_select(x):\n    return x\n\ndef other():\n    return 2\n");
  fs.writeFileSync(path.join(dir, "big.py"), Array.from({ length: 900 }, (_, i) => `x${i} = ${i}`).join("\n"));
  fs.writeFileSync(path.join(dir, "secret.txt"), "token hf_abcdefghijklmnopqrstuvwxyz0123 here");
  return dir;
}


test("the brief contains the question and the named function, not the rest of the file", async () => {
  const dir = ws();
  const { brief } = await buildBrief(defaultRunner, dir, { question: "Is a single pass possible?", files: [{ path: "k.py", symbol: "head_select" }] }, 50_000);
  assert.match(brief, /# Question\nIs a single pass possible\?/);
  assert.match(brief, /# k\.py \(lines 1-2\)\n1\tdef head_select/);
  assert.ok(!brief.includes("def other"));
});

test("a large file needs a range or symbol; secrets in files are redacted", async () => {
  const dir = ws();
  await assert.rejects(buildBrief(defaultRunner, dir, { question: "q", files: ["big.py"] }, 50_000), /pass a symbol or a start\/end range/);
  const { brief } = await buildBrief(defaultRunner, dir, { question: "q", files: ["secret.txt"] }, 50_000);
  assert.ok(!brief.includes("hf_abcdef"));
});

test("files outside the workspace are refused", async () => {
  await assert.rejects(buildBrief(defaultRunner, ws(), { question: "q", files: ["../../etc/passwd"] }, 50_000), /outside the workspace/);
});
