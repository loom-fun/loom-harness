// Attribution (lib/attribution.ts): loom_try credits merged with a lead's, the champion commit's trailer, CREDITS.md's
// harness section merged between markers (the hand-written rest untouched), and the mention check (a note, never a refusal).
//
//   node --test test/attribution.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { creditHint, externalMentions, mergeCredits, writeCreditsFile } from "../lib/attribution.ts";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

test("mentions of outside work: URLs, arXiv, #numbers, known engines; a hint only without credits", () => {
  const m = externalMentions("port of gufo-org/gufo#1340 E1(b), see https://github.com/gufo-org/gufo/pull/1340");
  assert.ok(m.includes("https://github.com/gufo-org/gufo/pull/1340"));
  assert.ok(m.includes("gufo-org/gufo#1340"));
  assert.ok(m.includes("gufo"));
  assert.ok(externalMentions("as in FlashAttention-2 (arXiv:2307.08691)").includes("FlashAttention"));
  assert.ok(externalMentions("as in FlashAttention-2 (arXiv:2307.08691)").some((x) => /arXiv/i.test(x)));
  assert.deepEqual(externalMentions("hoist the SWA check out of the loop; 3x fewer branches"), []);
  assert.match(creditHint(["like vLLM's paged KV"], undefined)!, /mentions vLLM but has no credits/);
  assert.equal(creditHint(["like vLLM's paged KV"], [{ url: "https://github.com/vllm-project/vllm" }]), undefined);
  assert.deepEqual(mergeCredits([{ url: "a", author: "x" }], [{ url: "a" }, { url: "b" }]).map((c) => c.url), ["a", "b"]);
});

test("CREDITS.md: the harness section is merged between markers; the hand-written table is left byte for byte", () => {
  const ws = tmp("credits-");
  const l = new Ledger(path.join(ws, ".loom-distro", "experiments.jsonl"));
  const hand = "# Credits\n\n| Technique | Source |\n|---|---|\n| coupled drafting | https://github.com/gufo-org/gufo/pull/1340 |\n";
  fs.writeFileSync(path.join(ws, "CREDITS.md"), hand);
  l.append({ kind: "variant", label: "t48", verdict: "better", summary: "Writes attention output in half precision.", credits: [{ url: "https://github.com/gufo-org/gufo/pull/1340", author: "francescobozzo", ref: "gufo#1340" }] } as any);
  l.append({ kind: "variant", label: "t70", verdict: "better", hypothesis: "Paged KV as in vLLM.", credits: [{ url: "https://github.com/vllm-project/vllm", author: "vLLM team", ref: "vllm", license: "Apache-2.0" }] } as any);
  l.append({ kind: "variant", label: "t71", verdict: "worse", credits: [{ url: "https://x/y" }] } as any);
  writeCreditsFile(ws, l);
  const a = fs.readFileSync(path.join(ws, "CREDITS.md"), "utf-8");
  assert.ok(a.startsWith(hand), "the hand-written part is untouched");
  assert.match(a, /- t70: Paged KV as in vLLM\. — vLLM team, \[vllm\]\(https:\/\/github\.com\/vllm-project\/vllm\), Apache-2\.0/);
  assert.doesNotMatch(a, /- t48:/, "already credited by hand: not repeated");
  assert.doesNotMatch(a, /t71/, "not kept: not listed");
  // A hand edit above and a second run: the section is replaced, the edit kept, nothing duplicated.
  fs.writeFileSync(path.join(ws, "CREDITS.md"), a.replace("| coupled drafting |", "| coupled drafting (edited) |"));
  writeCreditsFile(ws, l);
  const b = fs.readFileSync(path.join(ws, "CREDITS.md"), "utf-8");
  assert.match(b, /coupled drafting \(edited\)/);
  assert.equal(b.match(/harness:credits:start/g)?.length, 1);
});
