// Automatic dev -> main promotion (lib/mainpromote.ts): the three checks, the evidence (loom-main-evidence/1) with its
// sha256 file, PROMOTE only when all pass; perf needs a primary resolved better with its CI clear of zero.
//
//   node --test test/mainpromote.test.ts

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { buildEvidence, gatesFromFinish, perfVsMain, selfConsistencyFrom, writeEvidence } from "../lib/mainpromote.ts";
import { higherIsBetter } from "../lib/stats.ts";
import { tmp } from "./helpers.ts";

const sdk = { hrx_loom: "0.3.0", source: "pypi" };
const cmp = (deltaPct: number, lo: number, hi: number, verdict: string) => ({ deltaPct, ciLowPct: lo, ciHighPct: hi, verdict }) as any;

test("gates from a finish run: each gate with counts, context admission, the source's sha; any failure or a lower level fails", () => {
  const fd = tmp("fin-");
  fs.writeFileSync(path.join(fd, "gates.json"), JSON.stringify({ verdict: "PASS", level: "full", ts: "2026-11-26T04:20:00", gates: { compare: { pass: true }, agent: { pass: true }, spec: { pass: true } }, context_admit: { admitted: true, tokens: 262065, context: 262144 } }));
  fs.writeFileSync(path.join(fd, "gates_compare.log"), '{"prompts": 24, "bad": 0, "verdict": "PASS"}\n');
  fs.writeFileSync(path.join(fd, "gates_agent.log"), "6 turns, 0 failing\n");
  const g = gatesFromFinish(fd, "local", sdk);
  assert.equal(g.pass, true);
  assert.deepEqual(g.gates.compare, { pass: true, count: "24/24" });
  assert.deepEqual(g.gates.context_admit, { pass: true, tokens: 262065, context: 262144 });
  assert.equal(g.machine, "local");
  assert.equal(g.sdk?.hrx_loom, "0.3.0");
  fs.writeFileSync(path.join(fd, "gates.json"), JSON.stringify({ verdict: "PASS", level: "dev", gates: { compare: { pass: true } } }));
  assert.equal(gatesFromFinish(fd, "local", sdk).pass, false, "LEVEL=full only");
});

test("self-consistency: T=1 100/100 and logits bitwise with max_abs 0 pass; anything less fails", () => {
  const ok = selfConsistencyFrom('SELF_CONSISTENCY_T1 PASS\n{"verdict": "PASS", "t1_backstop": {"pass": true, "identical": "100/100"}, "logit_parity": {"pass": true, "max_abs_diff": 0.0, "bitwise": "18/18"}}', "rig2", sdk);
  assert.equal(ok.pass, true);
  assert.equal(ok.t1_identical, "100/100");
  assert.equal(ok.logits_bitwise, "18/18");
  assert.equal(ok.machine, "rig2");
  assert.equal(selfConsistencyFrom('{"verdict": "FAIL", "t1_backstop": {"identical": "52/100"}, "logit_parity": {"bitwise": "18/18", "max_abs_diff": 0}}', "rig2", sdk).pass, false);
  assert.equal(selfConsistencyFrom("the ssh banner only", "rig2", sdk).pass, false);
});

test("perf vs main: a primary resolved better with its CI clear of zero passes; noise never promotes; a trade needs a resolved win too", () => {
  const base = { primary: ["dec_tps", "pf8k_tps"], machine: "rig3", sdk, minGainPct: 0, candidate: { sha: "d".repeat(40), programs_sha256: "c" }, baseline: { sha: "m".repeat(40), programs_sha256: "b" }, higherIsBetter };
  const win = perfVsMain({ verdict: "better", pairs: 6, dropped: 0, reason: "", comparisons: { dec_tps: cmp(2.1, 0.8, 3.4, "better"), pf8k_tps: cmp(0.1, -0.4, 0.6, "noise") } }, base);
  assert.equal(win.pass, true);
  assert.equal(win.metrics.dec_tps.ci_low_pct, 0.8);
  const noise = perfVsMain({ verdict: "noise", pairs: 10, dropped: 0, reason: "", comparisons: { dec_tps: cmp(0.2, -0.3, 0.7, "noise") } }, base);
  assert.equal(noise.pass, false);
  assert.equal(perfVsMain({ verdict: "better", pairs: 6, dropped: 0, reason: "", comparisons: { dec_tps: cmp(0.6, 0.1, 1.1, "better") } }, { ...base, minGainPct: 1 }).pass, false, "under autoRelease.main.minGainPct");
  const trade = perfVsMain({ verdict: "better", pairs: 6, dropped: 0, reason: "trade", trade: { gains: [{ metric: "dec64k_tps", pct: 3.5 }], losses: [{ metric: "pf32k_tps", pct: 0.7 }] }, comparisons: { dec_tps: cmp(3.5, 2.4, 4.6, "better"), pf8k_tps: cmp(-0.7, -1.0, -0.4, "worse") } }, base);
  assert.equal(trade.pass, true);
  assert.equal(trade.trade?.losses[0].metric, "pf32k_tps");
});

test("evidence: PROMOTE only when all three pass (HOLD with reasons otherwise); written with its sha256 file", () => {
  const ws = tmp("ws-");
  const fd = tmp("fin-");
  fs.writeFileSync(path.join(fd, "gates.json"), JSON.stringify({ verdict: "PASS", level: "full", gates: { compare: { pass: true } } }));
  const gates_full = gatesFromFinish(fd, "local", sdk);
  const self_consistency = selfConsistencyFrom('{"verdict": "PASS", "t1_backstop": {"identical": "100/100"}, "logit_parity": {"bitwise": "18/18", "max_abs_diff": 0}}', "rig2", sdk);
  const p = { primary: ["dec_tps"], machine: "rig3", sdk, minGainPct: 0, candidate: { sha: "d".repeat(40), programs_sha256: "c" }, baseline: { sha: "m".repeat(40), programs_sha256: "b" }, higherIsBetter };
  const perf_ok = perfVsMain({ verdict: "better", pairs: 6, dropped: 0, reason: "", comparisons: { dec_tps: cmp(2, 1, 3, "better") } }, p);
  const head = { workspace: "inkling2", model: "Inkling-2-Mini", repo: "loom-fun/x", dev_sha: "d".repeat(40), main_sha_before: "m".repeat(40), package: { programs_sha256: "c", dir: "/p" }, sdk, harness: "abc" };
  const ev = buildEvidence({ ...head, checks: { gates_full, self_consistency, perf_vs_main: perf_ok } });
  assert.equal(ev.schema, "loom-main-evidence/1");
  assert.equal(ev.verdict, "PROMOTE");
  assert.deepEqual(ev.reasons, []);
  const file = writeEvidence(ws, ev);
  assert.equal(file, path.join(ws, "bench", "main", "d".repeat(40), "evidence.json"));
  const sum = fs.readFileSync(`${file}.sha256`, "utf-8").split(" ")[0];
  assert.equal(sum, createHash("sha256").update(fs.readFileSync(file)).digest("hex"));
  const hold = buildEvidence({ ...head, checks: { gates_full, self_consistency, perf_vs_main: perfVsMain({ verdict: "noise", pairs: 10, dropped: 0, reason: "", comparisons: { dec_tps: cmp(0.1, -0.2, 0.4, "noise") } }, p) } });
  assert.equal(hold.verdict, "HOLD");
  assert.match(hold.reasons[0], /^perf_vs_main: noise; no primary resolved better/);
});

test("the main commit message: title, 'Promoted from dev <sha>', the three checks with their numbers, then the notes", async () => {
  const { mainMessage } = await import("../lib/mainpromote.ts");
  const fd = tmp("fin-");
  fs.writeFileSync(path.join(fd, "gates.json"), JSON.stringify({ verdict: "PASS", level: "full", gates: { compare: { pass: true } }, context_admit: { admitted: true, tokens: 262065, context: 262144 } }));
  fs.writeFileSync(path.join(fd, "gates_compare.log"), '{"prompts": 24, "bad": 0}\n');
  const ev = buildEvidence({
    workspace: "inkling2", model: "m", repo: "r", dev_sha: "2e5ffb830755d61f60c7860be537700212da1289", main_sha_before: "a".repeat(40), package: { programs_sha256: "e6bb54d16cf4aaaa", dir: "/p" }, sdk, harness: "h",
    checks: {
      gates_full: gatesFromFinish(fd, "local", sdk),
      self_consistency: selfConsistencyFrom('{"verdict": "PASS", "t1_backstop": {"identical": "100/100"}, "logit_parity": {"bitwise": "18/18", "max_abs_diff": 0}}', "rig3", sdk),
      perf_vs_main: perfVsMain({ verdict: "better", pairs: 6, dropped: 0, reason: "", comparisons: { dec64k_tps: cmp(2.15, 1.2, 3.1, "better") } }, { primary: ["dec64k_tps"], machine: "rig3", sdk, minGainPct: 0, candidate: { sha: "2e5f", programs_sha256: "e6" }, baseline: { sha: "a".repeat(40), programs_sha256: "b" }, higherIsBetter }),
    },
  });
  const m = mainMessage(ev, "Faster decode at 64k context (+2.2%)\n\nChanges since the previous main release:\n- one\n");
  const lines = m.split("\n");
  assert.equal(lines[0], "Faster decode at 64k context (+2.1%) than the previous main", "the title is measured against the previous main, not the notes' chained gains");
  assert.match(m, /Promoted from dev 2e5ffb830755d61f60c7860be537700212da1289 \(main was aaaaaaaaaaaa\)/);
  assert.match(m, /Full gates \(LEVEL=full, local, hrx-loom 0\.3\.0\): compare pass \(24\/24\), context admit pass \(262,065\/262,144\)\./);
  assert.match(m, /drafted == undrafted 100\/100 seed for seed, logits bitwise 18\/18 \(max abs 0\)/);
  assert.match(m, /Faster than the previous main \(rig3, 6 pairs, hrx-loom 0\.3\.0\): dec64k_tps \+2\.15% \[1\.20, 3\.10\]\./);
  assert.match(m, /Changes since the previous main release:\n- one/);
});

test("autoRelease.main.standIn: only while main is still its commit; the evidence, message and title name the original main", async () => {
  const { mainMessage, mainTitle, standInFor } = await import("../lib/mainpromote.ts");
  const s = { mainSha: "2fae3e8140eb", pkg: "pkg_starter", label: "the loom-skills starter build 51c55e2e" };
  assert.equal(standInFor(s, "2fae3e8140ebacdc0142ba2f023a29e4dbe676c7"), s);
  assert.equal(standInFor(s, "9".repeat(40)), undefined, "main moved (the first promotion): fetch main as before");
  assert.equal(standInFor(undefined, "2fae3e8140ebacdc0142ba2f023a29e4dbe676c7"), undefined, "off when absent");
  const fd = tmp("fin-");
  fs.writeFileSync(path.join(fd, "gates.json"), JSON.stringify({ verdict: "PASS", level: "full", gates: { compare: { pass: true } } }));
  const perf = perfVsMain({ verdict: "better", pairs: 6, dropped: 0, reason: "", comparisons: { dec_tps: cmp(41.8, 40.1, 43.5, "better") } }, { primary: ["dec_tps"], machine: "rig3", sdk, minGainPct: 0, candidate: { sha: "d".repeat(40), programs_sha256: "74" }, baseline: { sha: "2fae3e8140ebacdc0142ba2f023a29e4dbe676c7", programs_sha256: "51", stand_in: s.label }, higherIsBetter });
  assert.equal(perf.pass, true, "the first promotion still needs a resolved gain");
  assert.equal(perf.baseline.stand_in, s.label);
  const ev = buildEvidence({ workspace: "qwen36", model: "m", repo: "r", dev_sha: "d".repeat(40), main_sha_before: "2fae3e8140ebacdc0142ba2f023a29e4dbe676c7", package: { programs_sha256: "74", dir: "/p" }, sdk, harness: "h", checks: { gates_full: gatesFromFinish(fd, "local", sdk), self_consistency: selfConsistencyFrom('{"verdict": "PASS", "t1_backstop": {"identical": "100/100"}, "logit_parity": {"bitwise": "16/16", "max_abs_diff": 0}}', "rig3", sdk), perf_vs_main: perf } });
  assert.equal(ev.verdict, "PROMOTE");
  assert.equal(mainTitle(perf), "Faster decode (+41.8%) than the original main");
  assert.match(mainMessage(ev, "t\n\nnotes"), /- Faster than the original main \(the loom-skills starter build 51c55e2e, measured in place of main 2fae3e8140eb\) \(rig3, 6 pairs/);
});

test("a fetched package is staged like a built one: weights become symlinks to the same-inode local model files", async () => {
  const { stageFetchedPackage } = await import("../lib/mainpromote.ts");
  const root = tmp("stage-");
  const models = path.join(root, "models");
  fs.mkdirSync(models);
  fs.writeFileSync(path.join(models, "target.gguf"), "w");
  const fetched = path.join(root, "fetched");
  fs.mkdirSync(path.join(fetched, "parameter"), { recursive: true });
  fs.mkdirSync(path.join(fetched, "program"), { recursive: true });
  fs.linkSync(path.join(models, "target.gguf"), path.join(fetched, "parameter", "target.gguf"));
  fs.writeFileSync(path.join(fetched, "parameter", "only-here.gguf"), "x");
  fs.writeFileSync(path.join(fetched, "program", "llm.loom"), "p");
  fs.writeFileSync(path.join(fetched, "llm_config.json"), "{}");
  fs.writeFileSync(path.join(fetched, ".loom-fetch.lock"), "");
  const dest = path.join(root, "pkgs", "73b6d82574");
  assert.deepEqual(stageFetchedPackage(fetched, dest, [path.join(models, "target.gguf")]), { linked: 1, copied: 1 });
  assert.equal(fs.readlinkSync(path.join(dest, "parameter", "target.gguf")), path.join(models, "target.gguf"));
  assert.ok(fs.existsSync(path.join(dest, "program", "llm.loom")) && fs.existsSync(path.join(dest, "llm_config.json")));
  assert.ok(!fs.existsSync(path.join(dest, ".loom-fetch.lock")));
});

test("main title: the gains measured against the previous main (the first promotion said +15.4% chained since the run's baseline; measured +1.6%)", async () => {
  const { mainTitle } = await import("../lib/mainpromote.ts");
  const m = (delta_pct: number, verdict = "better") => ({ delta_pct, ci_low_pct: delta_pct - 0.5, ci_high_pct: delta_pct + 0.5, verdict });
  const p = { metrics: { dec_tps: m(1.56), code_tps: m(5.27), code_step_ms: m(-2.83), pf2k_tps: m(1.19), pf8k_tps: m(0.2, "noise") } } as any;
  assert.equal(mainTitle(p, "Faster decode (+15.4%), code decode (+15.1%) and prefill at 8k (+4.5%), correctness fixes"), "Faster code decode (+5.3%) and decode (+1.6%) than the previous main, correctness fixes", "the 100-character title limit drops the smallest gain");
  assert.equal(mainTitle(p, "Faster decode (+15.4%)"), "Faster code decode (+5.3%), decode (+1.6%) and prefill at 2k (+1.2%) than the previous main");
  assert.equal(mainTitle({ metrics: { dec_tps: m(0.1, "noise") } } as any, "Correctness fixes"), "Correctness fixes over the previous main");
  assert.ok(mainTitle(p, "x, correctness fixes").length <= 100);
});

test("the change list of a main release starts after the previous main release (a release-main ledger row), dev after the previous dev release", async () => {
  const { releaseChanges } = await import("../lib/hfmessage.ts");
  const { Ledger } = await import("../lib/ledger.ts");
  const ledger = new Ledger(path.join(tmp("led-"), "experiments.jsonl"));
  const later = () => new Promise((r) => setTimeout(r, 5)); // distinct timestamps
  const row = async (label: string) => (await later(), ledger.append({ kind: "variant", label, verdict: "better" } as any));
  const task = async (label: string, evidence: string) => (await later(), ledger.append({ kind: "task", label, verdict: "PASS", evidence } as any));
  await row("t60");
  await task("release-dev", "t60");
  await task("release-main", "t60");
  await row("t70");
  await task("release-dev", "t70");
  await row("t80");
  assert.deepEqual(releaseChanges(ledger, "t80", "main").changes.map((r) => r.label), ["t80", "t70"]);
  assert.deepEqual(releaseChanges(ledger, "t80", "dev").changes.map((r) => r.label), ["t80"]);
});

test("main fetch uses the pinned local origins (bench/fetch_origins.txt) when present: only --origin=NAME=/existing/dir", async () => {
  const { fetchOriginArgs } = await import("../lib/mainpromote.ts");
  const ws = tmp("ws-");
  assert.deepEqual(fetchOriginArgs(ws), []);
  const snap = tmp("snap-");
  fs.mkdirSync(path.join(ws, "bench"));
  fs.writeFileSync(path.join(ws, "bench", "fetch_origins.txt"), `--origin=checkpoint=${snap} --origin=drafter=/no/such/dir --rm-rf=/ ;echo\n`);
  assert.deepEqual(fetchOriginArgs(ws), [`--origin=checkpoint=${snap}`]);
  fs.mkdirSync(path.join(ws, "pub"));
  fs.writeFileSync(path.join(ws, "pub", "model.json"), JSON.stringify({ presets: { chat: {}, "chat-r9700": {} } }));
  assert.deepEqual(fetchOriginArgs(ws), ["--preset=chat", `--origin=checkpoint=${snap}`], "several presets: the first is named");
});

test("self-consistency from qwen35's gate: T=1 counts per comparison are summed; its pass flag counts; Inkling's single count still works", async () => {
  const { selfConsistencyFrom } = await import("../lib/mainpromote.ts");
  const q = (t1pass: boolean, ident: string) => `SELF_CONSISTENCY_T1 PASS {}\n${JSON.stringify({ verdict: "PASS", t1_backstop: { pass: t1pass, comparisons: { d0_vs_d3: { identical: ident, first_diffs: [] } }, seconds: 600 }, logit_parity: { pass: true, bitwise: "20/20", max_abs_diff: 0 } })}`;
  const ok = selfConsistencyFrom(q(true, "50/50"), "rig3", sdk);
  assert.equal(ok.t1_identical, "50/50");
  assert.equal(ok.pass, true);
  assert.equal(selfConsistencyFrom(q(true, "49/50"), "rig3", sdk).pass, false);
  assert.equal(selfConsistencyFrom(q(false, "50/50"), "rig3", sdk).pass, false, "its own pass flag says no");
  const ink = selfConsistencyFrom('{"verdict": "PASS", "t1_backstop": {"identical": "100/100"}, "logit_parity": {"bitwise": "18/18", "max_abs_diff": 0}}', "rig3", sdk);
  assert.deepEqual([ink.t1_identical, ink.pass], ["100/100", true]);
});

test("autoRelease.main.primary + anyPrimaryWins: a long-context win (t136: pf32k, pf64k, dec32k) promotes; with measure's short primaries it is inconclusive", async () => {
  const { resolveConfig } = await import("../lib/config.ts");
  const { decide } = await import("../lib/measure.ts");
  const { mainMeasure } = await import("../lib/mainpromote.ts");
  const jit = (i: number, base: number, pct = 0.4) => base * (1 + (((i * 37) % 7) - 3) * (pct / 300));
  const rounds = Array.from({ length: 6 }, (_, i) => ({
    champ: { dec_tps: jit(i, 97.6), code_tps: jit(i + 1, 128.9), pf2k_tps: jit(i + 2, 2915), pf8k_tps: jit(i + 3, 3183), pf32k_tps: jit(i, 2400), pf64k_tps: jit(i + 1, 1800), dec32k_tps: jit(i + 2, 60), dec64k_tps: jit(i + 3, 45) },
    trial: { dec_tps: jit(i + 4, 97.6), code_tps: jit(i + 5, 128.9), pf2k_tps: jit(i + 6, 2915), pf8k_tps: jit(i, 3183), pf32k_tps: jit(i + 1, 2526), pf64k_tps: jit(i + 2, 1998), dec32k_tps: jit(i + 3, 67), dec64k_tps: jit(i + 4, 54.2) },
  }));
  const raw = { measure: { primary: ["dec_tps", "code_tps", "pf8k_tps"], tradeoff: { ratio: 3, maxLossPct: 1 } } };
  const short = resolveConfig({ ...raw, autoRelease: { main: { enabled: true } } }, { cwd: tmp("mp-") });
  assert.notEqual(decide(rounds, mainMeasure(short)).verdict, "better", "short primaries: the long win does not count");
  const long = resolveConfig({ ...raw, autoRelease: { main: { enabled: true, primary: ["dec_tps", "code_tps", "pf2k_tps", "pf8k_tps", "pf32k_tps", "pf64k_tps", "dec32k_tps"], anyPrimaryWins: true } } }, { cwd: tmp("mp-") });
  const mm = mainMeasure(long);
  assert.deepEqual(mm.measure.primary.slice(-3), ["pf32k_tps", "pf64k_tps", "dec32k_tps"]);
  assert.equal(mm.measure.tradeoff?.maxLossPct, 1, "measure's tradeoff rules stay");
  const d = decide(rounds, mm);
  assert.equal(d.verdict, "better", d.reason);
  const p = perfVsMain(d, { primary: mm.measure.primary, machine: "rig3", sdk: null, minGainPct: 0, candidate: { sha: "a", programs_sha256: "x" }, baseline: { sha: "b", programs_sha256: "y" }, higherIsBetter: () => true });
  assert.equal(p.pass, true);
  // A primary clearly worse still vetoes (no trade rule covers 3%).
  const worse = rounds.map((r) => ({ ...r, trial: { ...r.trial, dec_tps: r.trial.dec_tps * 0.97 } }));
  assert.notEqual(decide(worse, mm).verdict, "better");
});
