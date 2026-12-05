// scripts/loom/credits_to_ack.py: a port's CREDITS.md -> make_info.py build --acknowledgments JSON (the card's
// Acknowledgments section): external, shipped techniques of the package's champion chain only, each link credited to its
// author, both table layouts and the harness-recorded bullets.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Ledger } from "../lib/ledger.ts";
import { writeState } from "../lib/state.ts";
import { loomFinish } from "../lib/status.ts";
import { tmp } from "./helpers.ts";

const SCRIPT = new URL("../scripts/loom/credits_to_ack.py", import.meta.url).pathname;
const FIX = new URL("./fixtures/credits/qwen35.md", import.meta.url).pathname;
const run = (...args: string[]) => {
  const r = spawnSync("python3", [SCRIPT, ...args], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout) as Array<{ technique: string; credits: Array<{ name: string; url: string }> }>;
};

test("qwen35 layout: each link to its author, the checkpoint's org gets its repo, parked/internal/later rows left out", () => {
  const rows = run(FIX, "--lineage", "t4,t27,t5");
  const by = (t: string) => rows.find((r) => r.technique.startsWith(t))!.credits.map((c) => `${c.name} <${c.url}>`);
  assert.deepEqual(rows.map((r) => r.technique.slice(0, 18)), ["Exact top-k", "Unique-expert dedu", "DFlash block-diffu", "DFlash drafter che", "Transposes the val"]);
  assert.deepEqual(by("Exact top-k"), ["Park et al., Qrita (arXiv:2602.01518) <https://arxiv.org/abs/2602.01518>"]);
  assert.deepEqual(by("Unique-expert"), ["Yuzheng Lan, arXiv:2610.34440 <https://arxiv.org/abs/2610.34440>", "Nihmar, Nihmar/omphalos#551 <https://github.com/Nihmar/omphalos/pull/551>"]);
  assert.deepEqual(by("DFlash block"), [
    "Jian Chen, Yesheng Liang, Zhijian Liu (z-lab), DFlash: Block Diffusion for Flash Speculative Decoding, arXiv:2602.06036 <https://arxiv.org/abs/2602.06036>",
    "Jian Chen, Yesheng Liang, Zhijian Liu (z-lab), z-lab/dflash <https://github.com/z-lab/dflash>",
  ]);
  assert.deepEqual(by("DFlash drafter checkpoint"), [
    "Anbeeld, Anbeeld/Qwen3.5-35B-A3B-DFlash-GGUF <https://huggingface.co/Anbeeld/Qwen3.5-35B-A3B-DFlash-GGUF>",
    "z-lab / Modal (z-lab/Qwen3.5-35B-A3B-DFlash) <https://huggingface.co/z-lab/Qwen3.5-35B-A3B-DFlash>",
  ]);
  assert.deepEqual(by("Transposes"), ["Nathanw1014 (strix-llama.cpp#159) <https://github.com/Nathanw1014/strix-llama.cpp>", "dpeabody-amd (rocKE#13895) <https://github.com/ROCm/rocKE>"]);
});

test("--lineage-git --upto: the chain from 'champion tN:' commits up to the finished champion", () => {
  const ws = tmp("cred-");
  const git = (...a: string[]) => spawnSync("git", a, { cwd: ws, encoding: "utf-8" });
  git("init", "-q");
  git("config", "user.email", "t@t");
  git("config", "user.name", "t");
  for (const t of ["t4", "t5", "t9"]) {
    fs.writeFileSync(path.join(ws, "k.py"), t);
    git("add", "-A");
    git("commit", "-qm", `champion ${t}: x`);
  }
  assert.ok(run(FIX, "--lineage-git", ws, "--upto", "t9").some((r) => r.technique.startsWith("A later")));
  const t5 = run(FIX, "--lineage-git", ws, "--upto", "t5");
  assert.ok(!t5.some((r) => r.technique.startsWith("A later")), "t9's credit is not in t5's package");
  assert.ok(t5.some((r) => r.technique.startsWith("Transposes")));
  const bad = spawnSync("python3", [SCRIPT, FIX, "--lineage-git", ws, "--upto", "t77"], { encoding: "utf-8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /t77 is not a champion/);
});

test("inkling2 layout (Source column with author, ref, link): same rows as devtest/card/credits_to_ack.py", () => {
  const f = path.join(tmp("cred-"), "CREDITS.md");
  fs.writeFileSync(f, "# Credits\n\n## Techniques in the kit\n\n| Technique | Where in the kit (file / env knob) | Source (author, ref, link) | License | Trial / commit |\n|---|---|---|---|---|\n| Coupled drafter proposals | `kit/draft/x.py` | francescobozzo, gufo-org/gufo#1340, https://github.com/gufo-org/gufo/pull/1340 | MIT | t35 |\n");
  assert.deepEqual(run(f), [{ technique: "Coupled drafter proposals", credits: [{ name: "francescobozzo, gufo-org/gufo#1340", url: "https://github.com/gufo-org/gufo/pull/1340" }] }]);
});

test("loomFinish refuses a champion with a borrowed idea lacking a credit record, and proceeds once credited or recorded in CREDITS.md", async () => {
  const ws = tmp("fin-cred-");
  const marker = path.join(ws, "ran.flag");
  const cfg = resolveConfig({
    commands: { finish: { smoke: `bash -c 'touch ${marker} && echo ok'` } },
  }, { cwd: ws });
  const ledger = new Ledger(cfg.ledgerPath);
  writeState(cfg.stateDir, {
    champion: { label: "t2", hash: "h2", env: {}, metrics: { dec_tps: 110 }, pkg: path.join(ws, "pkg"), ts: "2026-12-01T00:00:00Z" },
    best: {},
  });

  // Kept trial t1 (original work, no external mentions) + t2 (mentions gufo#1415 with NO credits) -> MUST REFUSE!
  ledger.append({ kind: "variant", label: "t1", verdict: "better", hypothesis: "original inner loop unroll" });
  ledger.append({ kind: "variant", label: "t2", verdict: "better", hypothesis: "tail-epoch absorption from gufo#1415" });
  const refused = await loomFinish(cfg, defaultRunner, ledger);
  assert.equal(refused.ok, false);
  assert.match(refused.summary, /Finish refused.*t2.*gufo#1415/);
  assert.equal(fs.existsSync(marker), false, "no finish stage may run when uncredited borrowed ideas exist");

  // Once CREDITS.md accounts for t2, loomFinish proceeds and executes the stage.
  fs.writeFileSync(path.join(ws, "CREDITS.md"), "# Credits\n\n| Tail absorption | kit/x.py | francescobozzo, gufo#1415, https://github.com/gufo-org/gufo/pull/1415 | MIT | t2 |\n");
  const okViaFile = await loomFinish(cfg, defaultRunner, ledger);
  assert.equal(okViaFile.ok, true, okViaFile.summary);
  assert.equal(fs.existsSync(marker), true);

  // Kept trial t3 with a lead AND explicit credits -> proceeds even without CREDITS.md mentioning t3!
  fs.rmSync(marker);
  writeState(cfg.stateDir, {
    champion: { label: "t3", hash: "h3", env: {}, metrics: { dec_tps: 120 }, pkg: path.join(ws, "pkg"), ts: "2026-12-01T00:01:00Z" },
    best: {},
  });
  ledger.append({
    kind: "variant",
    label: "t3",
    verdict: "better",
    lead: "intuit-dspark-1",
    hypothesis: "intuit dual drafter",
    credits: [{ url: "https://huggingface.co/intuit/Inkling-2-Mini-dspark", author: "Intuit", license: "Apache-2.0" }],
  } as any);
  const okViaCredits = await loomFinish(cfg, defaultRunner, ledger);
  assert.equal(okViaCredits.ok, true, okViaCredits.summary);
  assert.equal(fs.existsSync(marker), true);
});

import * as os from "node:os";
import { verifyCreditsNoShrinkage } from "../lib/attribution.ts";
import { packageProgramsSha256 } from "../lib/autorelease.ts";

test("verifyCreditsNoShrinkage rejects truncated CREDITS.md and accepts superset", () => {
  const base = [
    "| Technique | Where | Source | License | Trial |",
    "|---|---|---|---|---|",
    "| Row A | kit/a.py | Src A | MIT | t10 |",
    "| Row B | kit/b.py | Src B | Apache-2.0 | t20 |",
  ].join("\n");
  const truncated = [
    "| Technique | Where | Source | License | Trial |",
    "|---|---|---|---|---|",
    "| Row C | kit/c.py | Src C | MIT | hotfix |",
  ].join("\n");
  const superset = base + "\n| Row C | kit/c.py | Src C | MIT | hotfix |\n";
  const rBad = verifyCreditsNoShrinkage(base, truncated);
  assert.equal(rBad.ok, false);
  if (!rBad.ok) assert.equal(rBad.missing.length, 2);
  const rGood = verifyCreditsNoShrinkage(base, superset);
  assert.equal(rGood.ok, true);
  assert.equal(rGood.checked, 2);
});

test("packageProgramsSha256 strips '// Generated by' headers and matches identical program trees", () => {
  const mk = (hdr: string) => {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), "ar-sha-"));
    fs.mkdirSync(path.join(d, "program"), { recursive: true });
    fs.writeFileSync(path.join(d, "program", "llm.loom"), `${hdr}kernel.def @k() {}\n`);
    return d;
  };
  const a = mk("// Generated by kit v1\n");
  const b = mk("// Generated by kit v2\n");
  try {
    const sa = packageProgramsSha256(a);
    const sb = packageProgramsSha256(b);
    assert.ok(sa && sa.length === 64);
    assert.equal(sa, sb);
  } finally {
    fs.rmSync(a, { recursive: true, force: true });
    fs.rmSync(b, { recursive: true, force: true });
  }
});
