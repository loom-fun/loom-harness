// The Hugging Face commit message of a release (lib/hfmessage.ts): plain title with measured numbers, the kept changes
// since the previous release, gate counts, requirements and the card's state; no ids in the title, under 2,000 chars.
//
//   node --test test/hfmessage.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent } from "../lib/events.ts";
import { faithful, hfMessage, needs, plain } from "../lib/hfmessage.ts";
import { Ledger } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

test("the commit message: plain title with measured gains, changes newest first with credits, gates with counts, requirements, card", () => {
  const ws = tmp("hfmsg-");
  const cfg = resolveConfig({ workspace: ws, venv: path.join(ws, "no-venv") }, { cwd: ws });
  const l = new Ledger(cfg.ledgerPath);
  // Rows a second apart, in order.
  let sec = 0;
  const at = () => new Date(Date.UTC(2026, 10, 25, 12, 0, sec++)).toISOString();
  l.append({ ts: at(), kind: "variant", label: "t1", verdict: "baseline (first measurement becomes the champion)" } as any);
  l.append({ ts: at(), kind: "variant", label: "t2", verdict: "better", hypothesis: "Old change (t1 +1%) that came before the release." } as any);
  emitEvent(cfg, "kept", "t2 old: dec_tps +9.00%");
  l.append({ ts: at(), kind: "task", label: "release-dev", verdict: "PASS", evidence: "t2", sha: "abcdef1234567890" } as any);
  l.append({ ts: at(), kind: "variant", label: "t3", verdict: "better", mechanism: "Fuses the q8 dequant into the GEMM prologue (q19 follow-up) via a loop-carried prefetch; more text.", credits: [{ url: "https://x/1", author: "Ada", ref: "org/repo#1" }] } as any);
  emitEvent(cfg, "kept", "t3 q19-fuse: pf8k_tps +4.62%, pf2k_tps +1.10%, dec_tps +1.00%");
  l.append({ ts: at(), kind: "variant", label: "t4", verdict: "fix not kept: slower" } as any);
  l.append({ ts: at(), kind: "variant", label: "t5", verdict: "fix (perf-exempt, approved)", hypothesis: "Exact rsqrt on every norm path so sampling is exact." } as any);
  l.append({ ts: at(), kind: "variant", label: "t6", verdict: "better", hypothesis: "Wider decode tiles (64 VGPRs) for the sweet spot of occupancy.", summary: "Decodes with wider tiles so the GPU stays busier.", conditions: { sdk: "0.3.0" } } as any);
  emitEvent(cfg, "kept", "t6 tiles: dec_tps +12.80%, code_tps +3.00%");
  const fd = path.join(ws, "bench", "finish", "t6-x");
  fs.mkdirSync(fd, { recursive: true });
  fs.writeFileSync(path.join(fd, "gates.json"), JSON.stringify({ level: "full", gates: { compare: { pass: true }, vision: { pass: true }, agent: { pass: true }, spec: { pass: true } }, context_admit: { admitted: true, tokens: 262065, context: 262144 } }));
  fs.writeFileSync(path.join(fd, "gates_compare.log"), 'x\n{"prompts": 24, "full_match": 11, "bad": 0, "verdict": "PASS"}\n');
  fs.writeFileSync(path.join(fd, "gates_vision.log"), 'VISION_RESULT {"verdict": "PASS", "cases": 6, "failed": []}\n');
  fs.writeFileSync(path.join(fd, "gates_agent.log"), "6 turns, 0 failing; final answer: '42.0'\n");
  fs.writeFileSync(path.join(fd, "gates_spec.log"), "SPEC_CHECK PASS: 17/17 completions identical, sampled seed-for-seed 7/7\n");
  fs.writeFileSync(path.join(fd, "stages-sdk.json"), JSON.stringify({ "gates-full": { hrx_loom: "0.3.0", source: "pypi" } }));
  fs.writeFileSync(path.join(fd, "card_inputs.json"), JSON.stringify({ perf: "current" }));
  const pub = path.join(ws, "pub");
  fs.mkdirSync(pub, { recursive: true });
  fs.writeFileSync(path.join(pub, "model.json"), JSON.stringify({ weights: { gguf: { repository: "unsloth/X-GGUF", revision: "8078d149" } } }));

  const m = hfMessage({ cfg, ledger: l, champion: "t6", target: "dev", pubDir: pub, finishdir: fd });
  const [title, blank, ...rest] = m.split("\n");
  assert.equal(title, "Faster decode (+13.9%), prefill at 8k (+4.6%) and code decode (+3.0%), correctness fixes", "decode chained: 1.128 x 1.010");
  assert.ok(title.length <= 100);
  assert.doesNotMatch(title, /\b(?:[ts]\d+|q\d{2,})\b/, "no trial or queue ids in the title");
  assert.equal(blank, "");
  const body = rest.join("\n");
  assert.match(body, /^Changes since the previous dev release abcdef123456, newest first:/);
  const changes = rest.filter((x) => x.startsWith("- "));
  assert.equal(changes.length, 3, "t3, t5, t6: not the change before the release, not a fix that was not kept");
  assert.match(changes[0], /^- Faster decode: Decodes with wider tiles so the GPU stays busier \(measured decode \+12\.8%, code decode \+3\.0%\)$/, "the loom_try summary is used");
  assert.match(changes[1], /^- Correctness fix: Exact rsqrt on every norm path so sampling is exact \(kept for correctness, not speed\)$/);
  assert.match(changes[2], /^- Faster prefill at 8k: Fuses the q8 dequant into the GEMM prologue \(measured prefill at 8k \+4\.6%, prefill at 2k \+1\.1%, decode \+1\.0%; technique from Ada \(org\/repo#1\)\)$/);
  assert.match(body, /Quality: gates at LEVEL=full: compare pass \(24\/24\), vision pass \(6\/6\), agent pass \(6\/6\)\./);
  assert.match(body, /Self-consistency \(drafted == undrafted, seed for seed\): pass, 17\/17 completions identical, sampled 7\/7\./);
  assert.match(body, /Context admission: admitted 262,065\/262,144 tokens\./);
  assert.match(body, /Requirements: hrx-loom 0\.3\.0 or newer; GGUF source unsloth\/X-GGUF@8078d149\./);
  // Sonnet's plain sentences replace the mechanism for changes without a summary.
  const viaSonnet = hfMessage({ cfg, ledger: l, champion: "t6", target: "dev", pubDir: pub, finishdir: fd, summaries: { t3: "Merges two steps of prefill into one, so less data moves through memory." } });
  assert.match(viaSonnet, /- Faster prefill at 8k: Merges two steps of prefill into one, so less data moves through memory \(measured prefill at 8k \+4\.6%/);
  fs.rmSync(path.join(fd, "card_inputs.json"));
  assert.match(hfMessage({ cfg, ledger: l, champion: "t6", target: "dev", pubDir: pub, finishdir: fd }), /Card: performance section pending re-measurement for these programs\./);
  assert.match(body, /Card: performance re-measured on these programs\./);
  assert.doesNotMatch(m, /sweet/i);
  assert.ok(m.length < 2000);
  // A trade lists its loss, and the loss counts in the chained title.
  l.append({ ts: at(), kind: "variant", label: "t7", verdict: "better", summary: "Keeps long-context attention data on chip.", trade: { gains: [{ metric: "dec64k_tps", pct: 3.55 }], losses: [{ metric: "pf32k_tps", pct: 0.68 }] } } as any);
  emitEvent(cfg, "kept", "t7 lds: dec64k_tps +3.55%, pf32k_tps -0.68%");
  const t = hfMessage({ cfg, ledger: l, champion: "t7", target: "dev", pubDir: pub, finishdir: fd });
  assert.match(t, /- Faster decode at 64k context: Keeps long-context attention data on chip \(measured decode at 64k context \+3\.5%; trade-off: prefill at 32k -0\.7%\)/);
  // Long histories are cut to the cap with a count of the rest.
  const short = hfMessage({ cfg, ledger: l, champion: "t6", target: "dev", pubDir: pub, finishdir: fd, maxChars: 900 });
  assert.ok(short.length <= 900, `${short.length}`);
  assert.match(short, /- and \d earlier change\(s\)/);
});

test("plain: a change's first clause, without trial or queue ids", () => {
  assert.equal(plain("Resubmit triple-proven q19 prefill win (t60 +0.82%, t64 +1.08%) with the full env; more."), "Resubmit triple-proven prefill win with the full env");
});

test("requirements: a package built on an older SDK says so; only the current one is 'or newer'", () => {
  assert.equal(needs("0.2.0", "0.3.0"), "hrx-loom 0.2.0 (also runs on 0.3.0)");
  assert.equal(needs("0.3.0", "0.3.0"), "hrx-loom 0.3.0 or newer");
  assert.equal(needs("0.3.0", undefined), "hrx-loom 0.3.0 or newer");
  assert.equal(needs("0.10.0", "0.9.1"), "hrx-loom 0.10.0 or newer");
});

test("a plain rewrite is kept only when faithful: no added or changed number, no ids, one short line", () => {
  const src = "Removes 8 VGPRs and 30 instructions on the dense GEMM (q19 follow-up), +1.4% prefill.";
  assert.equal(faithful(src, "Trims the matrix multiply so prefill is faster."), true);
  assert.equal(faithful(src, "Saves 8 registers in the matrix multiply."), true);
  assert.equal(faithful(src, "Saves 9 registers in the matrix multiply."), false, "a changed number");
  assert.equal(faithful(src, "A t68 change to the matrix multiply."), false, "a trial id");
  assert.equal(faithful(src, "line one\nline two"), false);
});

test("the title chain and the change list skip trials the champion does not contain: demoted (restored), reverted, off its history; corrections print once", async () => {
  const { spawnSync } = await import("node:child_process");
  const { clearCorrections, correctionsFile, droppedTrials } = await import("../lib/hfmessage.ts");
  const ws = tmp("hflineage-");
  const env = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const git = (...a: string[]) => spawnSync("git", a, { cwd: ws, env, encoding: "utf-8" });
  git("init", "-q");
  const commit = (msg: string) => git("commit", "-q", "--allow-empty", "-m", msg);
  commit("champion t1: baseline");
  commit("champion t2: decode tiles");
  commit("champion t3: WY-chunked GDN prefill");
  commit("champion t2: restored; t3 held for the user's approval");
  commit("champion t4: 4-wave MoE down");
  git("branch", "side", "HEAD~3");
  commit("champion t5: fused norm");
  commit('Revert "champion t5: fused norm"');
  commit("champion t6: concurrent schedule");
  git("checkout", "-q", "side");
  commit("champion t7: a champion off this history");
  git("checkout", "-q", "-");
  assert.deepEqual([...droppedTrials(ws, "t4")].sort(), ["t3", "t7"]);
  assert.deepEqual([...droppedTrials(ws, "t6")].sort(), ["t3", "t5", "t7"]);
  assert.deepEqual([...droppedTrials(tmp("nogit-"), "t4")], [], "no history: nothing dropped");

  const cfg = resolveConfig({ workspace: ws, venv: path.join(ws, "no-venv") }, { cwd: ws });
  const l = new Ledger(cfg.ledgerPath);
  let sec = 0;
  const at = () => new Date(Date.UTC(2026, 10, 26, 12, 0, sec++)).toISOString();
  l.append({ ts: at(), kind: "variant", label: "t1", verdict: "baseline (first measurement becomes the champion)" } as any);
  l.append({ ts: at(), kind: "variant", label: "t2", verdict: "better", summary: "Wider decode tiles." } as any);
  emitEvent(cfg, "kept", "t2 tiles: dec_tps +2.00%");
  l.append({ ts: at(), kind: "task", label: "release-dev", verdict: "PASS", evidence: "t2", sha: "aaaa1111bbbb2222" } as any);
  l.append({ ts: at(), kind: "variant", label: "t3", verdict: "better", summary: "Chunked GDN prefill." } as any);
  emitEvent(cfg, "kept", "t3 wy: pf8k_tps +8.33%, pf2k_tps +6.88%");
  l.append({ ts: at(), kind: "variant", label: "t4", verdict: "better", summary: "Four waves per MoE down group." } as any);
  emitEvent(cfg, "kept", "t4 4wave: dec_tps +1.00%");
  const pub = path.join(ws, "pub");
  fs.mkdirSync(pub, { recursive: true });
  const m4 = hfMessage({ cfg, ledger: l, champion: "t4", target: "dev", pubDir: pub });
  assert.equal(m4.split("\n")[0], "Faster decode (+1.0%)", "not t3's prefill gains (qwen35 dev 721983b8)");
  assert.deepEqual(m4.split("\n").filter((x) => x.startsWith("- ")), ["- Faster decode: Four waves per MoE down group (measured decode +1.0%)"]);
  assert.doesNotMatch(m4, /Corrections:/);
  l.append({ ts: at(), kind: "task", label: "release-dev", verdict: "PASS", evidence: "t4", sha: "721983b8cccc3333" } as any);
  l.append({ ts: at(), kind: "variant", label: "t5", verdict: "better", summary: "Fused norm." } as any);
  emitEvent(cfg, "kept", "t5 norm: dec_tps +3.00%");
  l.append({ ts: at(), kind: "variant", label: "t6", verdict: "better", summary: "Concurrent schedule." } as any);
  emitEvent(cfg, "kept", "t6 conc: dec_tps +4.00%");
  fs.mkdirSync(path.dirname(correctionsFile(cfg, "dev")), { recursive: true });
  fs.writeFileSync(correctionsFile(cfg, "dev"), "721983b8's title wrongly included the parked t68 prefill gains\n");
  const m6 = hfMessage({ cfg, ledger: l, champion: "t6", target: "dev", pubDir: pub });
  assert.equal(m6.split("\n")[0], "Faster decode (+4.0%)", "the reverted t5 is not chained");
  assert.match(m6, /\nCorrections:\n- 721983b8's title wrongly included the parked t68 prefill gains\n/);
  assert.doesNotMatch(hfMessage({ cfg, ledger: l, champion: "t6", target: "main", pubDir: pub }), /Corrections:/, "per target");
  clearCorrections(cfg, "dev");
  assert.doesNotMatch(hfMessage({ cfg, ledger: l, champion: "t6", target: "dev", pubDir: pub }), /Corrections:/);
});

test("plainSummaries: a provider/id rewrite model runs via pi (-nt -nc -ns --no-mcp --thinking low); 'sonnet' stays claude; 'off' runs nothing", async () => {
  const { plainSummaries } = await import("../lib/hfmessage.ts");
  const { fakeRunner } = await import("./helpers.ts");
  const ws = tmp("hfrew-");
  const cfgPi = resolveConfig({ workspace: ws, hfMessage: { rewrite: "gw/model-x" } }, { cwd: ws });
  const l = new Ledger(cfgPi.ledgerPath);
  l.append({ kind: "variant", label: "t2", verdict: "better", mechanism: "Fuses the q8 dequant into the GEMM prologue, saving 8 registers." } as any);
  const f = fakeRunner([[/^(pi|claude) /, () => ({ code: 0, stdout: "1: Combines dequantization with matrix multiplication to save 8 registers.\n" })]]);
  const s1 = await plainSummaries(f.run, cfgPi, l, ["t2"]);
  assert.equal(s1.t2, "Combines dequantization with matrix multiplication to save 8 registers.");
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].cmd, "pi");
  assert.equal(f.calls[0].opts?.env?.PI_SUBAGENT_DEPTH, "1");
  const a = f.calls[0].args;
  for (const flag of ["--print", "--no-session", "-ne", "-ns", "--no-mcp", "-nc", "-nt"]) assert.ok(a.includes(flag), flag);
  assert.equal(a[a.indexOf("--model") + 1], "gw/model-x");
  assert.equal(a[a.indexOf("--thinking") + 1], "low");
  // Cached on second call.
  await plainSummaries(f.run, cfgPi, l, ["t2"]);
  assert.equal(f.calls.length, 1);
  // "sonnet" is NOT aliased: it still runs claude -p --model sonnet.
  const ws2 = tmp("hfrew2-");
  const cfgCl = resolveConfig({ workspace: ws2, hfMessage: { rewrite: "sonnet" } }, { cwd: ws2 });
  const l2 = new Ledger(cfgCl.ledgerPath);
  l2.append({ kind: "variant", label: "t2", verdict: "better", mechanism: "Fuses q8 dequant into the GEMM prologue." } as any);
  const f2 = fakeRunner([[/^(pi|claude) /, () => ({ code: 0, stdout: "1: Combines dequantization with matrix multiplication.\n" })]]);
  await plainSummaries(f2.run, cfgCl, l2, ["t2"]);
  assert.equal(f2.calls[0].cmd, "claude");
  assert.equal(f2.calls[0].args[f2.calls[0].args.indexOf("--model") + 1], "sonnet");
  // "off": runs nothing.
  const cfgOff = resolveConfig({ workspace: tmp("hfrew3-"), hfMessage: { rewrite: "off" } }, { cwd: ws2 });
  const f3 = fakeRunner([[/^(pi|claude) /, () => ({ code: 0, stdout: "1: x\n" })]]);
  await plainSummaries(f3.run, cfgOff, l2, ["t2"]);
  assert.equal(f3.calls.length, 0);
});
