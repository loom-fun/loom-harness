// The strict quality gate at main promotion (lib/numericgate.ts, scripts/loom/numeric_gate.py): the bar's thresholds
// (tighten only), each tier's verdict, the analysis math, batching, and the whole gate with fakes (no GPU): a pass with
// its cost and cache, a failure bisected to the first failing dev release with main held, and a check that cannot run.
//
//   node --test test/numeric-gate.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { BAR, type Release, backstopVerdict, corpusVerdict, costLine, devReleasesSinceMain, effectiveBar, gateForMain, greedyVerdict, mainBatchDue, opVerdict, splitVerdict, strictGate } from "../lib/numericgate.ts";
import { items } from "../lib/workqueue.ts";
import { readState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const FIX = path.join(import.meta.dirname, "fixtures");

test("the bar: the config may tighten a threshold, never relax one", () => {
  assert.deepEqual(effectiveBar({}).bar, { ...BAR });
  const t = effectiveBar({ bar: { kldMean: 1e-4, top1: 0.99, minPositions: 5000 } });
  assert.equal(t.refused, undefined);
  assert.equal(t.bar.kldMean, 1e-4);
  assert.equal(t.bar.minPositions, 5000);
  const loose = effectiveBar({ bar: { kldMean: 1e-3, top1: 0.97, nmse: 1e-6, confidentLead: 2 } });
  assert.match(loose.refused!, /relaxes the user's bar: kldMean 0\.001 \(the bar: 0\.0005\), top1 0\.97 \(the bar: 0\.985\), nmse 0\.000001 \(the bar: 1e-7\), confidentLead 2/);
});

test("tiers: op NMSE, split, corpus, greedy, backstop verdicts", () => {
  const bar = { ...BAR };
  assert.equal(opVerdict({ cases: [] }, bar).status, "cannot");
  assert.equal(opVerdict({ cases: [{ op: "gdn", shape: [512], nmse: 5e-8, finite: true }] }, bar).status, "pass");
  const op = opVerdict({ cases: [{ op: "gdn_wy", shape: [513, 128], nmse: 2.6e-4, finite: true }, { op: "gdn", shape: [9], nmse: 1e-9, finite: false }] }, bar);
  assert.equal(op.status, "fail");
  assert.match(op.detail, /2 of 2 op cases over NMSE 1\.00e-7 or non-finite \(worst gdn_wy 2\.60e-4\)/);

  assert.equal(splitVerdict({ items: [{ key: "a@512", first_pos: 512, rows: 100, mismatched: 0, first_bad: null }] }).status, "pass");
  assert.equal(splitVerdict({ items: [{ key: "a@512", first_pos: null, rows: 0, mismatched: 0, first_bad: null }] }).status, "cannot");
  assert.match(splitVerdict({ items: [{ key: "a@512", first_pos: 512, rows: 100, mismatched: 3, first_bad: 520 }] }).detail, /not split-invariant: a@512 from position 520 \(3 of 100 rows differ\)/);

  const ok = { positions: 2500, kld_mean: 3e-4, kld_median: 1e-4, kld_p99: 2e-3, kld_max: 1e-2, tail_mean: 0.02, top1: 0.99, confident: 1800, top1_confident: 0.998, dnll: 0.001, ci: [-0.002, 0.004] as [number, number], by_category: { chat: { positions: 500, dnll: 0.002, ci: [-0.001, 0.005] as [number, number] } } };
  assert.equal(corpusVerdict({ cand: ok }, bar).status, "pass");
  assert.equal(corpusVerdict({ cand: { ...ok, positions: 1999 } }, bar).status, "cannot");
  const gufo = corpusVerdict({ cand: { ...ok, by_category: { chat: { positions: 500, dnll: 0.0145, ci: [0.0049, 0.0241] } } } }, bar);
  assert.equal(gufo.status, "fail", "gufo #758: chat NLL +0.0145 [+0.0049, +0.0241]");
  assert.match(gufo.detail, /chat: NLL change 0\.0145 nats, CI \[0\.0049, 0\.0241\] excludes 0/);
  const ll = corpusVerdict({ cand: { ...ok, kld_mean: 8.3e-3, kld_median: 1.9e-3, top1: 0.968 } }, bar);
  assert.match(ll.detail, /mean KLD 8\.30e-3 > 5\.00e-4; median KLD 1\.90e-3 > 2\.00e-4; top-1 96\.80% < 98\.50%/, "llama.cpp #26001");
  // A measured noise floor scales the KLD limits (4x), never the top-1 or NLL rules.
  assert.equal(corpusVerdict({ cand: { ...ok, kld_mean: 7e-4 }, floor: { positions: 2500, kld_mean: 2e-4, kld_median: 5e-5 } }, bar).status, "pass");
  assert.equal(corpusVerdict({ cand: { ...ok, kld_mean: 9e-4 }, floor: { positions: 2500, kld_mean: 2e-4, kld_median: 5e-5 } }, bar).status, "fail");

  const items = Array.from({ length: 50 }, (_, i) => ({ id: `p${i}`, identical: i >= 2, at: i < 2 ? 7 : undefined }));
  const agent = { ref: ["x"], cand: ["x"] };
  assert.equal(greedyVerdict({ items: items.slice(0, 49) }, {}, agent, bar).status, "cannot");
  assert.equal(greedyVerdict({ items }, { p0: 0.1, p1: 0.2 }, undefined, bar).status, "cannot");
  const ties = greedyVerdict({ items }, { p0: 0.1, p1: 0.2 }, agent, bar);
  assert.equal(ties.status, "pass");
  assert.ok(ties.lines!.some((l) => /near-tie \(listed\): p0 at token 7, the reference leads by 0\.100 logit/.test(l)));
  assert.match(greedyVerdict({ items }, { p0: 0.1, p1: 1.4 }, agent, bar).detail, /1 greedy divergence\(s\) at a lead of 0\.25 logit or more/, "gufo #850: a 1.4-nat flip");
  assert.match(greedyVerdict({ items }, { p0: 0.1, p1: 0.1 }, { ref: [], cand: ["literal_protocol_raw_xml"] }, bar).detail, /new agent fixture failures: literal_protocol_raw_xml/);

  const niah = { ref: { "16384@0.5": true, "32768@0.5": true }, cand: { "16384@0.5": true, "32768@0.5": true } };
  assert.equal(backstopVerdict({ ref: 0.9, cand: 0.88, n: 1319 }, niah, bar).status, "pass");
  assert.match(backstopVerdict({ ref: 0.9, cand: 0.86, n: 1319 }, niah, bar).detail, /GSM8K 4\.0 points below the reference/);
  assert.match(backstopVerdict({ ref: 0.9, cand: 0.9, n: 1319 }, { ...niah, cand: { "16384@0.5": true, "32768@0.5": false } }, bar).detail, /long-context cases lost: 32768@0\.5/);
  assert.equal(backstopVerdict(undefined, niah, bar).status, "cannot");
});

test("the analysis math: the KLD lower bound, the paired bootstrap, GSM8K answers", () => {
  const r = spawnSync("python3", ["-B", path.join(FIX, "numeric_gate_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});

const fakeEnv = { LOOM_SERVE_BIN: path.join(FIX, "fake_server.py"), NUMERIC_GATE_SETTLE_S: "0", LOOM_DISTRO_TEST: "1" };
async function withEnv<T>(env: Record<string, string>, f: () => Promise<T>): Promise<T> {
  const old = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    return await f();
  } finally {
    for (const [k, v] of Object.entries(old)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

test("main batching: N dev releases or H hours since the last main; the dev releases since main come from the ledger", () => {
  const t = (h: number) => new Date(Date.UTC(2026, 10, 26, h)).toISOString();
  const batch = { minReleases: 3, maxHours: 12 };
  assert.equal(mainBatchDue([], t(0), Date.parse(t(20)), batch).due, false);
  assert.deepEqual(mainBatchDue([{ ts: t(1) }, { ts: t(2) }], t(0), Date.parse(t(3)), batch), { due: false, why: "2 of 3 dev releases, 3.0 of 12 h since the last main" });
  assert.match(mainBatchDue([{ ts: t(1) }, { ts: t(2) }, { ts: t(3) }], t(0), Date.parse(t(4)), batch).why, /^3 dev releases since the last main/);
  assert.match(mainBatchDue([{ ts: t(1) }], t(0), Date.parse(t(13)), batch).why, /^13\.0 h since the last main with 1 dev release\(s\) waiting/);
  assert.equal(mainBatchDue([], t(0), Date.parse(t(2))).due, true, "without batch: every dev release, as before (autorelease.json's last)");
  const l = new Ledger(path.join(tmp("ngl-"), "l.jsonl"));
  for (const [label, ev] of [["release-dev", "t1"], ["release-main", "t1"], ["release-dev", "t3"], ["release-dev", "t5"]]) l.append({ kind: "task", label, evidence: ev, verdict: "PASS", sha: `sha-${ev}`, pkg: `pkg-${ev}` } as any);
  l.append({ kind: "task", label: "release-dev", evidence: "t6", verdict: "FAIL (exit 1)" } as any);
  const since = devReleasesSinceMain(l);
  assert.deepEqual(since.pending.map((r) => [r.label, r.sha, r.pkg]), [["t3", "sha-t3", "pkg-t3"], ["t5", "sha-t5", "pkg-t5"]]);
  assert.equal(since.lastMain?.label, "t1");
});

/** A workspace with champions t1 (main) .. tN (dev releases), each a "champion tN:" commit with its kernel.py and env. */
function releasesWs(spec: Array<{ label: string; kernel: string; env: Record<string, string> }>, conf: Record<string, unknown> = {}) {
  const ws = tmp("ngm-");
  const sh = (...a: string[]) => spawnSync("git", a, { cwd: ws, encoding: "utf-8" }).stdout.trim();
  sh("init", "-q");
  sh("config", "user.email", "t@t");
  sh("config", "user.name", "t");
  fs.cpSync(path.join(FIX, "numeric-kit"), path.join(ws, "kit"), { recursive: true });
  const prompt = (id: string, n: number) => `L=${n} ${Array.from({ length: n - 1 }, (_, i) => `${id}${i % 97}`).join(" ")}`;
  const msg = (id: string, n: number) => [{ role: "user", content: prompt(id, n) }];
  const dir = path.join(ws, "bench", "numeric");
  fs.mkdirSync(dir, { recursive: true });
  const cats = ["docs", "code", "chat", "tool", "long"];
  fs.writeFileSync(path.join(dir, "corpus.json"), JSON.stringify(cats.map((c) => ({ id: c, category: c, messages: msg(c, c === "long" ? 1200 : 450), positions: c === "long" ? { last: 400 } : "all" }))));
  fs.writeFileSync(path.join(dir, "split.json"), JSON.stringify([{ id: "s1", messages: msg("s1", 300), at: [64, 129] }, { id: "s2", messages: msg("s2", 200), at: [100] }]));
  fs.writeFileSync(path.join(dir, "greedy.json"), JSON.stringify(Array.from({ length: 50 }, (_, i) => ({ id: `g${i}`, category: "chat", messages: msg(`g${i}`, 20) }))));
  fs.writeFileSync(path.join(dir, "gsm8k.jsonl"), [1, 2, 3].map((i) => JSON.stringify({ id: i, question: `What is ${i}+${i}?`, answer: `#### ${2 * i}` })).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "haystack.txt"), Array.from({ length: 2400 }, (_, i) => `word${i}`).join(" "));
  fs.writeFileSync(path.join(ws, "tok.json"), JSON.stringify({ type: "whitespace" }));
  sh("add", "-A");
  sh("commit", "-qm", "fixtures");
  const cfg = resolveConfig(
    {
      workspace: ws,
      python: spawnSync("which", ["python3"], { encoding: "utf-8" }).stdout.trim(),
      commands: { build: `python3 ${path.join(FIX, "numeric_build.py")} {pkg}`, gate: "true" },
      quality: {
        numericGate: {
          enabled: true,
          referenceEnv: { GDN_FUSED2: "0" },
          tokenizer: "tok.json",
          estS: 0.01,
          // The op tests flag a tree whose kernel says WY (an F16 WY recurrence: NMSE 2.6e-4).
          opNmse: { cmd: `grep -q WY {src}/kernel.py && echo '{"cases": [{"op": "g_gdn_wy", "shape": [513, 128], "nmse": 2.6e-4, "finite": true}]}' || echo '{"cases": [{"op": "g_gdn_recurrence_pf", "shape": [513, 128], "nmse": 1e-9, "finite": true}]}'` },
          split: { prompts: "bench/numeric/split.json" },
          corpus: { file: "bench/numeric/corpus.json" },
          greedy: { prompts: "bench/numeric/greedy.json", tokens: 8, agentCmd: `echo '{"failures": []}'` },
          backstop: { gsm8k: "bench/numeric/gsm8k.jsonl", haystack: "bench/numeric/haystack.txt", lengths: [64] },
          ...conf,
        },
      },
    },
    { cwd: ws },
  );
  const ledger = new Ledger(cfg.ledgerPath);
  const rels: Release[] = [];
  for (const r of spec) {
    fs.writeFileSync(path.join(ws, "kernel.py"), r.kernel);
    sh("add", "-A");
    sh("commit", "-qm", `champion ${r.label}: ${r.kernel.trim()}`);
    ledger.append({ kind: "variant", label: r.label, env: r.env, verdict: "better" } as any);
    rels.push({ label: r.label, commit: sh("rev-parse", "HEAD"), env: r.env, sha: `sha-${r.label}` });
  }
  return { ws, cfg, ledger, git: new Git(defaultRunner, ws), rels };
}

test("the strict gate on a dev head: against the exact build of its own tree and the current main, with its cost; a second run reuses the measurements", async () => {
  const s = releasesWs([{ label: "t1", kernel: "v = 0\n", env: {} }, { label: "t2", kernel: "v = 1  # chunked prefill\n", env: { GDN_FUSED2: "1" } }]);
  const d = { cfg: s.cfg, git: s.git, run: defaultRunner, log: () => undefined };
  const r = await withEnv(fakeEnv, () => strictGate(d, s.rels[1], s.rels[0]));
  assert.equal(r.status, "pass", JSON.stringify(r.tiers, null, 1));
  assert.deepEqual(r.tiers.map((t) => `${t.vs ? `${t.tier}/${t.vs}` : t.tier} ${t.status}`), ["op pass", "decode pass", "split pass", "corpus/exact pass", "corpus/main pass", "greedy/exact pass", "greedy/main pass", "backstop/exact pass", "backstop/main pass"]);
  assert.match(r.tiers[3].lines![0], /^\d+ positions: KLD mean/);
  assert.match(costLine(r.cost), /^GPU \d+\.\d min \(op [\d.]+, decode [\d.]+, split [\d.]+, corpus\/exact [\d.]+/);
  assert.ok(r.cost.buildMin > 0);
  const again = await withEnv(fakeEnv, () => strictGate(d, s.rels[1], s.rels[0]));
  assert.equal(again.status, "pass");
  assert.ok(again.cost.cached.length >= 10, `reused: ${again.cost.cached.length}`);
  assert.ok(!again.cost.gpuMin["corpus/exact"], "the corpus arms come from the cache");
});

test("a failing dev head: the bisect over the dev releases since main finds the first failing one; main is held and a revert-or-fix item opened", async () => {
  const s = releasesWs([
    { label: "t1", kernel: "v = 0\n", env: {} },
    { label: "t2", kernel: "v = 1\n", env: {} },
    { label: "t3", kernel: "v = 2  # WY\n", env: {} },
    { label: "t4", kernel: "v = 3  # WY\n", env: {} },
    { label: "t5", kernel: "v = 4  # WY\n", env: {} },
  ]);
  const r = await withEnv(fakeEnv, () => gateForMain({ cfg: s.cfg, git: s.git, ledger: s.ledger, run: defaultRunner, log: () => undefined }, s.rels.slice(1), s.rels[0]));
  assert.equal(r.status, "fail");
  assert.equal(r.bisect?.firstBad?.label, "t3");
  assert.equal(r.bisect?.lastGood?.label, "t2");
  assert.match(r.text, /^strict gate: failed op on t5: 1 of 1 op cases over NMSE 1\.00e-7[\s\S]*first failing dev release: t3 \(sha-t3\), after t2 passed[\s\S]*cost: GPU/);
  const hold = readState(s.cfg.stateDir).mainHold!;
  assert.deepEqual([hold.head, hold.check, hold.status, hold.firstBad], ["t5", "op", "fail", "t3"]);
  assert.match(readEvents(s.cfg.stateDir).filter((e) => e.type === "promote-main-failed").at(-1)!.text, /^main held: the strict quality gate failed op on t5.*first failing dev release: t3/);
  const item = items(s.cfg.stateDir).at(-1)!;
  assert.match(item.title, /^Revert or fix t3: it fails the strict quality gate \(op\); main is held$/);
  assert.match(s.ledger.query({ kind: "task", label: "strict-gate" }).at(-1)!.verdict!, /^FAIL: op; first failing t3$/);
});

test("a check that cannot run holds main without a fix item; a relaxed threshold refuses to run", async () => {
  const s = releasesWs([{ label: "t1", kernel: "v = 0\n", env: {} }, { label: "t2", kernel: "v = 1\n", env: { GDN_FUSED2: "1" } }], { corpus: undefined });
  const r = await withEnv(fakeEnv, () => gateForMain({ cfg: s.cfg, git: s.git, ledger: s.ledger, run: defaultRunner, log: () => undefined }, s.rels.slice(1), s.rels[0]));
  assert.equal(r.status, "cannot");
  assert.deepEqual(r.gate.tiers.map((t) => t.status), ["pass", "pass", "pass", "cannot"]);
  assert.match(r.gate.tiers.at(-1)!.detail, /no quality\.numericGate\.corpus\.file/);
  assert.equal(readState(s.cfg.stateDir).mainHold?.status, "cannot");
  assert.equal(items(s.cfg.stateDir).length, 0);
  const loose = { ...s.cfg, quality: { ...s.cfg.quality, numericGate: { ...s.cfg.quality.numericGate!, bar: { top1: 0.9 } } } };
  await assert.rejects(strictGate({ cfg: loose, git: s.git, run: defaultRunner }, s.rels[1], s.rels[0]), /relaxes the user's bar: top1 0\.9/);
});

test("the tool fixtures' runner (the gate's agentCmd): one server, every fixture checked, {failures} printed", () => {
  const d = tmp("numfx-");
  fs.mkdirSync(path.join(d, "pkg"));
  spawnSync("python3", [path.join(FIX, "numeric_build.py"), path.join(d, "pkg")]);
  const set = path.join(d, "fx.json");
  fs.writeFileSync(set, JSON.stringify([
    { id: "call", messages: [{ role: "user", content: "weather in Oslo" }], expect: { type: "tool_call", any_of: ["get_weather"], required: { get_weather: ["city"] } } },
    { id: "echo", messages: [{ role: "user", content: "repeat <x/>" }], expect: { type: "exact", text: "<x/>" } },
  ]));
  const r = spawnSync("python3", [path.join(import.meta.dirname, "..", "scripts", "loom", "numeric_gate.py"), "fixtures", "--pkg", path.join(d, "pkg"), "--out", path.join(d, "out"), "--set", set], { encoding: "utf-8", env: { ...process.env, ...fakeEnv } });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout.trim().split("\n").at(-1)!), { failures: ["call", "echo"], n: 2 }, "the fake server answers neither");
});

test("strictGate allTiers:true runs every tier even when opNmse is missing, while remaining fail-closed", async () => {
  const s = releasesWs([{ label: "t1", kernel: "v = 0\n", env: {} }, { label: "t2", kernel: "v = 1\n", env: { GDN_FUSED2: "1" } }], { opNmse: undefined });
  const r = await withEnv(fakeEnv, () => strictGate({ cfg: s.cfg, git: s.git, run: defaultRunner }, s.rels[1], s.rels[0], undefined, undefined, { allTiers: true }));
  assert.equal(r.status, "cannot", "missing op tier must keep overall verdict fail-closed (cannot)");
  assert.equal(r.tiers[0].tier, "op");
  assert.equal(r.tiers[0].status, "cannot");
  assert.ok(r.tiers.length > 3, `expected all remaining tiers to run, got ${r.tiers.map((t) => t.tier).join(",")}`);
  assert.ok(r.tiers.some((t) => t.tier === "corpus" && t.status === "pass"), "corpus tier must still run and report");
});

import { execFileSync } from "node:child_process";

test("numeric_gate.py body() forces thinking off (reasoning_effort=none + enable_thinking=false), extract_message_fields scores reasoning+tool_calls, and fixture_passes handles structured tool_calls & stripped </tool_call>", () => {
  const script = path.resolve(import.meta.dirname, "..", "scripts", "loom", "numeric_gate.py");
  const py = `
import importlib.util, json
spec = importlib.util.spec_from_file_location("ng", ${JSON.stringify(script)})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
b_off = m.body("m", [{"role": "user", "content": "hi"}], 64)
b_on = m.body("m", [{"role": "user", "content": "hi"}], 64, thinking=True)
fx = {"id": "t1", "expect": {"type": "tool_call", "any_of": ["get_weather"], "required": {"get_weather": ["city"]}}}
msg_tc = {"content": "", "reasoning_content": "checking weather", "tool_calls": [{"function": {"name": "get_weather", "arguments": '{"city": "NYC"}'}}]}
msg_stripped = {"content": '<tool_call>{"name": "get_weather", "arguments": {"city": "LA"}}', "reasoning_content": ""}
msg_reason_only = {"content": "", "reasoning_content": "step 1 answer is 42"}
_, _, _, canon_tc = m.extract_message_fields(msg_tc)
_, _, _, canon_ro = m.extract_message_fields(msg_reason_only)
print(json.dumps({
  "off_effort": b_off.get("reasoning_effort"),
  "off_enable": b_off.get("enable_thinking"),
  "off_kwargs": (b_off.get("chat_template_kwargs") or {}).get("enable_thinking"),
  "on_enable": b_on.get("enable_thinking"),
  "pass_structured": m.fixture_passes(fx, msg_tc),
  "pass_stripped": m.fixture_passes(fx, msg_stripped),
  "fail_reason_only": m.fixture_passes(fx, msg_reason_only),
  "canon_tc_nonempty": "get_weather" in canon_tc and "checking weather" in canon_tc,
  "canon_ro_nonempty": "42" in canon_ro,
}))
`;
  const out = JSON.parse(execFileSync("python3", ["-c", py], { encoding: "utf8" }).trim());
  assert.equal(out.off_effort, "none");
  assert.equal(out.off_enable, false);
  assert.equal(out.off_kwargs, false);
  assert.equal(out.on_enable, true);
  assert.equal(out.pass_structured, true);
  assert.equal(out.pass_stripped, true);
  assert.equal(out.fail_reason_only, false);
  assert.equal(out.canon_tc_nonempty, true);
  assert.equal(out.canon_ro_nonempty, true);
});

import * as os from "node:os";

test("assert_hooks_present fails fast on prod pkg without hooks/llm.logits, and full_sweep.py --dry-run validates prod vs hooks_twin", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "loom-sweep-preflight-"));
  try {
    const prod = path.join(dir, "prod");
    const twin = path.join(dir, "twin");
    for (const d of [prod, twin]) fs.mkdirSync(path.join(d, "program"), { recursive: true });
    fs.writeFileSync(path.join(prod, "model.json"), JSON.stringify({ variants: { gguf: { services: { chat: { config: { "llm.logits": false } } } } } }));
    fs.writeFileSync(path.join(prod, "program", "control.loom"), "func.def @clean_prod() {}");
    fs.writeFileSync(path.join(prod, "program", "llm.loom"), "kernel.def @clean_prod() {}");
    fs.writeFileSync(path.join(twin, "model.json"), JSON.stringify({ variants: { gguf: { services: { chat: { config: { "llm.logits": true } } } } } }));
    fs.writeFileSync(path.join(twin, "program", "control.loom"), "func.def @p01_readback() {}");
    fs.writeFileSync(path.join(twin, "program", "llm.loom"), "kernel.def @g_p11d_plan() {}");

    const sweep = path.resolve(import.meta.dirname, "..", "scripts", "loom", "full_sweep.py");
    const ok = JSON.parse(execFileSync("python3", [sweep, "--prod-pkg", prod, "--hooks-twin-pkg", twin, "--dry-run"], { encoding: "utf8" }));
    assert.equal(ok.preflight, "PASS");
    assert.equal(ok.steps.find((s: any) => s.step === "strict_numeric_digest").kind, "hooks_twin");
    assert.equal(ok.steps.find((s: any) => s.step === "gates_full").kind, "production");

    // Passing prod as hooks-twin must fail fast before any GPU lock!
    assert.throws(() => execFileSync("python3", [sweep, "--prod-pkg", prod, "--hooks-twin-pkg", prod, "--dry-run"], { stdio: "pipe" }));

    // SDK pin check: package with 14-arg text_publish_epoch_v1 (hrx-loom 0.3.0) MUST fail fast on a 0.2.0 venv and PASS on a 0.3.0 venv!
    const svc14 = "func.def public @text_publish_epoch_v1(%a1: buffer, %a2: buffer, %a3: buffer, %a4: i32, %a5: i32, %a6: i32, %a7: i32, %a8: i32, %a9: buffer, %a10: buffer, %a11: buffer, %a12: buffer, %a13: buffer, %a14: buffer) {}";
    fs.writeFileSync(path.join(prod, "program", "service.loom"), svc14);
    fs.writeFileSync(path.join(twin, "program", "service.loom"), svc14);

    const venv02 = path.join(dir, "venv02");
    const venv03 = path.join(dir, "venv03");
    fs.mkdirSync(path.join(venv02, "lib", "python3.12", "site-packages", "hrx_loom-0.2.0.dist-info"), { recursive: true });
    fs.writeFileSync(path.join(venv02, "lib", "python3.12", "site-packages", "hrx_loom-0.2.0.dist-info", "METADATA"), "Name: hrx-loom\nVersion: 0.2.0\n");
    fs.mkdirSync(path.join(venv03, "lib", "python3.12", "site-packages", "hrx_loom-0.3.0.dist-info"), { recursive: true });
    fs.writeFileSync(path.join(venv03, "lib", "python3.12", "site-packages", "hrx_loom-0.3.0.dist-info", "METADATA"), "Name: hrx-loom\nVersion: 0.3.0\n");

    // Workspace loom-distro.json points to venv03 -> resolves automatically & PASSES!
    const ws = path.join(dir, "ws");
    fs.mkdirSync(ws, { recursive: true });
    fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ venv: venv03 }));
    const okSdk = JSON.parse(execFileSync("python3", [sweep, "--prod-pkg", prod, "--hooks-twin-pkg", twin, "--workspace", ws, "--dry-run"], {
      encoding: "utf8",
      env: { ...process.env, LOOM_VENV: "" },
    }));
    assert.equal(okSdk.preflight, "PASS");
    assert.equal(okSdk.steps[0].pkg_sdk, "0.3.0");
    assert.equal(okSdk.steps[0].venv_sdk, "0.3.0");

    // Passing mismatched venv02 (0.2.0 vs 0.3.0 package) MUST fail fast!
    assert.throws(() => execFileSync("python3", [sweep, "--prod-pkg", prod, "--hooks-twin-pkg", twin, "--venv", venv02, "--dry-run"], { stdio: "pipe" }));

    // --mode main: exports LOOM_SKILLS / LOOM_BENCH_SCRIPTS, sets continue_on_error: true, and preflight rejects missing LOOM_BENCH_SCRIPTS!
    const mainManifest = path.join(dir, "main_manifest.json");
    fs.writeFileSync(mainManifest, JSON.stringify({
      name: "unit-main-preflight",
      workspace: "/home/me/Projects/loom/work/inkling2",
      prod_pkg: prod,
      out_dir: path.join(dir, "main_out"),
      loom_skills: "/nonexistent/loom-skills-missing",
    }));
    const badPf = spawnSync("python3", [sweep, "--mode", "main", "--manifest", mainManifest, "--preflight"], { encoding: "utf8" });
    assert.notEqual(badPf.status, 0, "preflight must fail when LOOM_SKILLS/LOOM_BENCH_SCRIPTS path does not exist");
    const badParsed = JSON.parse(badPf.stdout);
    assert.equal(badParsed.preflight, "FAIL");
    assert.equal(badParsed.plan.continue_on_error, true);
    assert.ok(badParsed.errors.some((e: string) => e.includes("LOOM_SKILLS") || e.includes("LOOM_BENCH_SCRIPTS")));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
