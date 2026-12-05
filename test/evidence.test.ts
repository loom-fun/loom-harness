// The evidence store (lib/evidence.ts, redesign F1.3): a note or hypothesis quoting a quality number names its artifact,
// whose sha256 is recorded; without one the claim is refused (quality.evidence, default off).
//
//   node --test test/evidence.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { checkEvidence, qualityClaim } from "../lib/evidence.ts";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

test("quality claims: KL/TV numbers, n/N identical, bit-identical, lossless, drafted == undrafted; ordinary text is not one", () => {
  for (const t of ["KL 1.2e-5 over 200 seeds", "TV=0.003 at token 1", "200/200 seeds identical", "7/14 full match", "100% bit-identical", "a lossless change", "drafted == undrafted at T=1", "exactly the same output"]) assert.ok(qualityClaim(t), t);
  for (const t of ["MoE gate/up is 24.9% of the step", "TV show", "dec_tps +3.1%", "identical tile sizes", "keeps the KL divergence code path", undefined]) assert.equal(qualityClaim(t), undefined, String(t));
});

test("checkEvidence: no claim needs nothing; a claim needs an existing non-empty file, whose sha256 is recorded", () => {
  const ws = tmp("ws-");
  fs.mkdirSync(path.join(ws, "prof"));
  fs.writeFileSync(path.join(ws, "prof", "t1_cmp.jsonl"), '{"seed":1,"same":true}\n');
  fs.writeFileSync(path.join(ws, "empty.json"), "");
  assert.deepEqual(checkEvidence(ws, "faster tiles", undefined), { ok: true });
  const no = checkEvidence(ws, "200/200 seeds identical", undefined);
  assert.ok(!no.ok && /"200\/200 seeds identical" is a quality claim: name the artifact/.test(no.why));
  assert.match((checkEvidence(ws, "lossless", "prof/missing.jsonl") as any).why, /does not exist/);
  assert.match((checkEvidence(ws, "lossless", "prof") as any).why, /not a file/);
  assert.match((checkEvidence(ws, "lossless", "empty.json") as any).why, /is empty/);
  const ok = checkEvidence(ws, "200/200 seeds identical", "prof/t1_cmp.jsonl");
  assert.ok(ok.ok && ok.artifact!.sha256.length === 64 && ok.artifact!.path === path.join(ws, "prof", "t1_cmp.jsonl") && ok.artifact!.bytes === 23);
});

async function tool(ext: string, name: string, raw: Record<string, unknown>) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...raw }));
  fs.writeFileSync(path.join(ws, "seeds.jsonl"), "{}\n");
  const { default: mod } = await import(`../extensions/${ext}.ts`);
  const handlers: Record<string, Function[]> = {};
  const tools: Record<string, any> = {};
  mod({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => (tools[t.name] = t), registerCommand() {}, sendMessage() {}, getActiveTools: () => [], setActiveTools() {}, registerShortcut() {}, appendEntry() {} } as any);
  for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
  const exec = (p: Record<string, unknown>) => tools[name].execute("1", p, undefined, undefined, { cwd: ws });
  const done = async () => {
    for (const f of handlers.session_shutdown ?? []) await f({}, { cwd: ws });
  };
  return { ws, exec, done };
}

test("loom_note: with quality.evidence a claim without its artifact is not recorded; with it, the hash is; off, unchanged", async () => {
  const on = await tool("compaction", "loom_note", { quality: { evidence: true } });
  await assert.rejects(on.exec({ kind: "finding", text: "drafted == undrafted on 200/200 seeds" }), /not recorded: .*quality claim: name the artifact/);
  await on.exec({ kind: "finding", text: "drafted == undrafted on 200/200 seeds", artifact: "seeds.jsonl" });
  const note = new Ledger(path.join(on.ws, ".loom-distro", "experiments.jsonl")).notes().at(-1) as any;
  assert.equal(note.artifact.path, path.join(on.ws, "seeds.jsonl"));
  assert.match(note.artifact.sha256, /^[0-9a-f]{64}$/);
  await on.done();
  const off = await tool("compaction", "loom_note", {});
  await off.exec({ kind: "finding", text: "100% bit-identical" });
  assert.equal((new Ledger(path.join(off.ws, ".loom-distro", "experiments.jsonl")).notes().at(-1) as any).artifact, undefined);
  await off.done();
});

test("loom_try: with quality.evidence a hypothesis quoting a quality number without its artifact is refused before anything starts", async () => {
  const on = await tool("loom-bench", "loom_try", { quality: { evidence: true } });
  const r = await on.exec({ lever: "fused sampler", hypothesis: "lossless: TV 0.001 on the first token" });
  assert.equal(r.details.status, "refused");
  assert.match(r.content[0].text, /^Not started: "lossless" is a quality claim: name the artifact/);
  await on.done();
});

test("the first claim in the text is the one quoted, with its whole number", () => {
  assert.equal(qualityClaim("fused: TV 0.0031 on token 1, and lossless"), "TV 0.0031");
  assert.equal(qualityClaim("KL=1.2e-5"), "KL=1.2e-5");
});
