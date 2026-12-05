// Research rounds (lib/researchround.ts, redesign F3): off by default; one claude -p round on a schedule or for a
// question, read-only with the web; checked entries appended to KNOWLEDGE.md; a big strategy-level lever becomes a
// proposal event; refused entries say why. A fake runner stands in for claude; no API call.
//
//   node --test test/research-rounds.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { readEvents } from "../lib/events.ts";
import { Ledger } from "../lib/ledger.ts";
import { askResearch, parseEntries, profileFocus, roundBrief, roundOnce } from "../lib/researchround.ts";
import { updateState } from "../lib/state.ts";
import { fakeRunner, tmp } from "./helpers.ts";
import { addItem, startItem } from "../lib/workqueue.ts";

const T0 = Date.parse("2026-11-25T06:00:00Z");
const at = (h: number) => () => new Date(T0 + h * 3_600_000);

const GOOD = `<entry kind="closed-door" title="Launch fusion cannot pay on decode">
source: prof/fable_q36_diag.md and https://example.org/hrx-gaps
applies: decode is 97.6% GPU-busy on gfx1151 with hrx 0.2.0
bound: at most 2.4% of the step (34 ms idle of 1420 ms)
test: rung 0: re-read the timeline's idle share on the champion
lever: none
Idle time is 2.4% of the span, so removing every gap could not gain more than that.
</entry>

<entry kind="mechanism" title="Expert-parallel verify rows share MALL-resident experts">
source: https://example.org/mall-sharing
applies: 128 experts top-8, 4 verify rows at depth 3, 32 MB MALL
bound: the MoE gate/up family is 24.9% of the step
test: rung 1: microbenchmark two rows sharing experts vs disjoint
lever: 6%
When verify rows pick the same experts, the second read is served from MALL at ~1 TB/s.
</entry>

<entry kind="fact" title="Unsourced claim">
applies: x
bound: y
test: rung 0: z
lever: none
Something nobody can check.
</entry>

<entry kind="mechanism" title="A recipe">
source: https://example.org/recipe
applies: a
bound: b
test: rung 2: c
lever: none
1. Split the kernel into two.
</entry>

Closing: looked at the timeline and the MoE family.`;

function setup(rounds?: Record<string, unknown>, answer: { code?: number; stdout?: string } = {}) {
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "KNOWLEDGE.md"), "# Knowledge library\n\nFacts so far.\n");
  const cfg = resolveConfig({ workspace: ws, piModel: "gw/model-x", ...(rounds ? { researchRounds: rounds } : {}) }, { cwd: ws });
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t41", hash: "h", metrics: { dec_tps: 51.69, code_tps: 72.86 }, ts: "x" } as any;
  });
  new Ledger(cfg.ledgerPath).append({ kind: "variant", label: "t41", lever: "q37 fix", verdict: "kept (perf-exempt fix)", profileTop: [{ name: "g_ink_moe_gu_nvfp4", sharePct: 24.9 }] } as any);
  const f = fakeRunner([[/^(pi|claude) /, () => ({ code: answer.code ?? 0, stdout: answer.stdout ?? GOOD })]]);
  const deps = (h: number, force = false) => ({ cfg, run: f.run, now: at(h), force });
  const knowledge = () => fs.readFileSync(path.join(ws, "KNOWLEDGE.md"), "utf-8");
  return { ws, cfg, f, deps, knowledge };
}

test("off by default: no round", async () => {
  const s = setup();
  assert.match((await roundOnce(s.deps(0))).why, /research rounds are off/);
  assert.equal(s.f.calls.length, 0);
});

test("a round: one read-only pi call with web_search/web_extract and prefix file; checked entries appended; a big lever is a proposal", async () => {
  const savedExt = process.env.LOOM_PI_DEEP_RESEARCH_EXT;
  process.env.LOOM_PI_DEEP_RESEARCH_EXT = "/fake/pi-deep-research/extension.ts";
  try {
    const s = setup({ enabled: true });
    const r = await roundOnce(s.deps(0));
    assert.equal(r.why, "done");
    assert.equal(s.f.calls.length, 1);
    const c = s.f.calls[0];
    assert.equal(c.cmd, "pi");
    assert.equal(c.opts?.env?.PI_SUBAGENT_DEPTH, "1");
    assert.match(c.args.join(" "), /^--print --no-session -ne -nc -ns --no-mcp -e \/fake\/pi-deep-research\/extension\.ts --model gw\/model-x --thinking high --tools read,grep,find,ls,web_search,web_extract --append-system-prompt /);
    assert.doesNotMatch(c.args.join(" "), /\b(bash|edit|write)\b/i, "a round cannot change anything");
    const prefixFile = c.args[c.args.indexOf("--append-system-prompt") + 1];
    assert.equal(prefixFile, path.join(s.cfg.stateDir, "research-prefix.md"));
    const prefix = fs.readFileSync(prefixFile, "utf-8");
    assert.match(prefix, /return at most 3 entries[\s\S]*# The knowledge library \(KNOWLEDGE\.md\)\n\n# Knowledge library\n\nFacts so far\./);
    assert.match(c.opts!.input!, /\(scheduled\)[\s\S]*t41: dec_tps 51\.69, code_tps 72\.86[\s\S]*g_ink_moe_gu_nvfp4 24\.9%[\s\S]*t41 q37 fix: kept \(perf-exempt fix\)[\s\S]*none asked/);
    assert.deepEqual(r.entries!.map((e) => [e.kind, e.rung, e.leverPct]), [["closed-door", 0, undefined], ["mechanism", 1, 6]]);
    assert.deepEqual(r.refused!.map((x) => x.replace(/:.*/, "")), ['fact "Unsourced claim"', 'mechanism "A recipe"']);
    assert.match(r.refused!.join("\n"), /no checkable source[\s\S]*reads as code or a recipe/);
    const k = s.knowledge();
    assert.match(k, /^# Knowledge library\n\nFacts so far\.\n\n## Research round 2026-11-25 06:00 UTC\n\n### T1 closed-door: Launch fusion cannot pay on decode\n- Source: prof\/fable_q36_diag\.md and https:\/\/example\.org\/hrx-gaps\n- Applies: decode is 97\.6% GPU-busy[\s\S]*- Falsify \(rung 0\): re-read the timeline's idle share on the champion\n\nIdle time is 2\.4%/);
    assert.match(k, /### T2 mechanism: Expert-parallel verify rows share MALL-resident experts[\s\S]*- Gain: up to 6%/);
    assert.doesNotMatch(k, /Unsourced|A recipe/);
    // The generated block: the ranked open techniques, and the closed door.
    assert.match(k, /<!-- loom-research:begin[^\n]*-->\n## Research: open techniques, ranked by expected gain per GPU-hour[\s\S]*\| 1 \| T2 \| Expert-parallel verify rows share MALL-resident experts \| 6% \|[\s\S]*### Closed doors \(never re-proposed\)\n- T1 Launch fusion cannot pay on decode: closed door[\s\S]*<!-- loom-research:end -->/);
    const p = readEvents(s.cfg.stateDir).filter((e) => e.type === "proposal");
    assert.equal(p.length, 1);
    assert.match(p[0].text, /^research T2: Expert-parallel verify rows share MALL-resident experts, up to 6% \(p \?\); as a goal: loom-pi queue add 'Expert-parallel verify rows share MALL-resident experts' --goal 'When verify rows pick the same experts, the second read is served from MALL at ~1 TB\/s\.' --metric dec_tps --bound 'up to 6% \(p \?\)' --detail 'From research T2; cheapest test rung 1: microbenchmark two rows sharing experts vs disjoint\. Cite it: loom_try idea: T2\.'$/);
    assert.match(readEvents(s.cfg.stateDir).filter((e) => e.type === "research")[0].text, /research round: 2 new: T1 Launch fusion[\s\S]*Top: T2/);
    // The worker is told: the new entries and the top bets.
    const inbox = fs.readdirSync(path.join(s.cfg.stateDir, "inbox")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(fs.readFileSync(path.join(s.cfg.stateDir, "inbox", f), "utf-8")));
    assert.match(inbox[0].text, /^Research round \(KNOWLEDGE\.md updated\): 2 new: T1 [\s\S]*Best next bets by expected gain per GPU-hour:\n1\. T2 Expert-parallel verify rows share MALL-resident experts: up to 6% \(p \?\), cheapest test rung 1: microbenchmark two rows sharing experts vs disjoint \(~0\.25 GPU-h\)\nCite one with loom_try idea: <id>/);
    // A second round re-rates T2, closes nothing it cannot, and the block is rewritten in place (one block).
    s.f.calls.length = 0;
    await roundOnce(s.deps(9));
    assert.equal(s.knowledge().match(/loom-research:begin/g)!.length, 1);
    assert.match(s.f.calls[0].opts!.input!, /## Open techniques, ranked \(re-rate or close them\)\nT2 Expert-parallel[\s\S]*## Closed doors \(never re-propose\)\nT1 Launch fusion cannot pay on decode/);
  } finally {
    if (savedExt === undefined) delete process.env.LOOM_PI_DEEP_RESEARCH_EXT;
    else process.env.LOOM_PI_DEEP_RESEARCH_EXT = savedExt;
  }
});

test("legacy bare researchRounds model ('opus') still invokes claude -p with WebSearch/WebFetch", async () => {
  const s = setup({ enabled: true, model: "opus", effort: undefined });
  assert.equal((await roundOnce(s.deps(0))).why, "done");
  const c = s.f.calls[0];
  assert.equal(c.cmd, "claude");
  assert.equal(c.opts?.env?.CLAUDE_CODE_PROMPT_CACHE_TTL, "1h");
  assert.match(c.args.join(" "), /^-p --model opus .*--tools Read,Grep,Glob,WebSearch,WebFetch --allowedTools Read,Grep,Glob,WebSearch,WebFetch --permission-prompts none --exclude-dynamic-system-prompt-sections/);
});

test("re-ratings and closures from a round re-rank the list; the ranking is gain x p per GPU-hour", async () => {
  const { readTechniques, ranked, score } = await import("../lib/techniques.ts");
  const s = setup({ enabled: true });
  await roundOnce(s.deps(0));
  const RERANK = `<entry kind="mechanism" title="Cheap big bet">
source: https://example.org/big
applies: the head matvec is 5% of decode
bound: at most 5% of the step
test: rung 0: arithmetic on the head bytes
gain: 4% dec_tps
p: 0.5
cost: 0.05 GPU-h
The head reads 0.49 GB per token; a shortlist halves it.
</entry>
<rate id="T2" gain="6%" p="0.1" cost="1"/>
<close id="T9">not a technique of ours</close>`;
  const f2 = (await import("./helpers.ts")).fakeRunner([[/^(pi|claude) /, () => ({ code: 0, stdout: RERANK })]]);
  await roundOnce({ cfg: s.cfg, run: f2.run, now: at(9) });
  const list = readTechniques(s.cfg.stateDir);
  const t2 = list.find((t) => t.id === "T2")!;
  assert.deepEqual([t2.gainPct, t2.p, t2.costGpuH], [6, 0.1, 1]);
  assert.deepEqual(ranked(list).map((t) => t.id), ["T3", "T2"], "4% x 0.5 / 0.05 h = 40 beats 6% x 0.1 / 1 h = 0.6");
  assert.equal(score(list.find((t) => t.id === "T3")!), 40);
  const f3 = (await import("./helpers.ts")).fakeRunner([[/^(pi|claude) /, () => ({ code: 0, stdout: '<close id="T2">t52 measured the shared-expert reuse at 3%: no headroom</close>' })]]);
  await roundOnce({ cfg: s.cfg, run: f3.run, now: at(18) });
  assert.match(s.knowledge(), /### Closed doors \(never re-proposed\)[\s\S]*- T2 Expert-parallel verify rows share MALL-resident experts: closed by a research round: t52 measured the shared-expert reuse at 3%: no headroom/);
});


test("schedule, questions and the daily cap; a failed round keeps its questions", async () => {
  const s = setup({ enabled: true, everyH: 8, maxPerDay: 3 });
  await roundOnce(s.deps(0));
  assert.equal((await roundOnce(s.deps(2))).why, "nothing due");
  askResearch(s.cfg, "Is int8 WMMA faster than f16 on gfx1151?", "neon");
  assert.equal((await roundOnce(s.deps(3))).why, "done");
  assert.match(s.f.calls.at(-1)!.opts!.input!, /## Questions\n- Is int8 WMMA faster than f16 on gfx1151\? \(neon\)/);
  assert.equal((await roundOnce(s.deps(4))).why, "nothing due", "the question was answered");
  assert.equal((await roundOnce(s.deps(5, true))).why, "done", "--once forces a round");
  assert.match((await roundOnce(s.deps(6, true))).why, /3 rounds in the last 24 h/);
  const f = setup({ enabled: true }, { code: 1, stdout: "" });
  askResearch(f.cfg, "q1");
  assert.equal((await roundOnce(f.deps(0))).why, "failed");
  await roundOnce(f.deps(1));
  assert.match(f.f.calls.at(-1)!.opts!.input!, /- q1 \(user\)/, "asked again after the failure");
});

test("parseEntries keeps at most maxEntries; the CLI records a question", () => {
  const { entries, refused } = parseEntries(GOOD, 1);
  assert.equal(entries.length, 1);
  assert.match(refused.join("\n"), /over the limit of 1 entries per round/);
  const ws = tmp("ws-");
  fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", new URL("../scripts/launch.mjs", import.meta.url).pathname, "research", "--question", "why", "is", "prefill", "LDS-bound?"], { cwd: ws, encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /question recorded for the next research round \(research rounds are off/);
  assert.match(fs.readFileSync(path.join(ws, ".loom-distro", "research-questions.jsonl"), "utf-8"), /"question":"why is prefill LDS-bound\?"/);
});

test("a plateau (plateauTrials trials since the last kept champion) makes a round due once, with the plateau as its question", async () => {
  const s = setup({ enabled: true, everyH: 100, plateauTrials: 3 });
  await roundOnce(s.deps(0));
  updateState(s.cfg.stateDir, (st) => {
    st.champion = { ...st.champion!, ts: new Date(T0 + 3_600_000).toISOString() } as any;
  });
  const l = new Ledger(s.cfg.ledgerPath);
  const ts = (h: number) => new Date(T0 + h * 3_600_000).toISOString();
  l.append({ kind: "variant", label: "t42", verdict: "rejected", ts: ts(1.2) } as any);
  l.append({ kind: "variant", label: "t43", verdict: "rejected", ts: ts(1.5) } as any);
  assert.equal((await roundOnce(s.deps(2))).why, "nothing due", "2 trials since the champion");
  l.append({ kind: "variant", label: "t44", verdict: "rejected", ts: ts(2.5) } as any);
  assert.equal((await roundOnce(s.deps(3))).why, "done");
  assert.match(s.f.calls.at(-1)!.opts!.input!, /- The run is on a plateau: 3 trials since t41 was kept \(t42, t43, t44 the latest\), none kept/);
  assert.equal((await roundOnce(s.deps(4))).why, "nothing due", "one round per plateau");
});

test("loom_ask_research: hidden and refusing while research rounds are off; records the worker's question when on; leads.tool hides loom_lead", async () => {
  const { default: bench } = await import("../extensions/loom-bench.ts");
  for (const [raw, hidden] of [[{}, ["loom_ask_research"]], [{ researchRounds: { enabled: true }, leads: { tool: false } }, ["loom_lead"]]] as const) {
    const ws = tmp("ws-");
    fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify({ workspace: ".", ...raw }));
    const handlers: Record<string, Function[]> = {};
    const tools: Record<string, any> = {};
    let active: string[] = [];
    bench({ on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerTool: (t: any) => ((tools[t.name] = t), active.push(t.name)), registerCommand() {}, sendMessage() {}, getActiveTools: () => active, setActiveTools: (a: string[]) => (active = a) } as any);
    for (const f of handlers.session_start ?? []) await f({}, { cwd: ws });
    for (const n of hidden) assert.ok(!active.includes(n), `${n} hidden`);
    assert.ok(active.includes(hidden[0] === "loom_lead" ? "loom_ask_research" : "loom_lead"));
    const r = await tools.loom_ask_research.execute("1", { question: "Does MALL serve shared experts across verify rows?" });
    if (hidden[0] === "loom_ask_research") assert.match(r.content[0].text, /research rounds are off/);
    else assert.match(fs.readFileSync(path.join(ws, ".loom-distro", "research-questions.jsonl"), "utf-8"), /"who":"worker","question":"Does MALL serve shared experts/);
    for (const f of handlers.session_shutdown ?? []) await f({}, { cwd: ws });
  }
});

// Profile-aimed rounds (user request 2026-11-28): the champion's latest profile per scenario, where help is needed, the
// top families as default questions, and KNOWLEDGE.md's closed doors for them. Fixture profiles, no GPU.
function focusSetup(lane: boolean) {
  const ws = tmp("ws-");
  fs.mkdirSync(path.join(ws, "bench"));
  fs.writeFileSync(path.join(ws, "bench", "roofline.json"), JSON.stringify({ bw: 228e9, weight_bytes_per_token: 2.6e9, bytes_by_kind: { "experts (active)": 0.6e9 }, metrics: [{ metric: "prefill_8000", ceiling: 8000 }, { metric: "decode_tps", ceiling: 87 }] }));
  fs.writeFileSync(path.join(ws, "KNOWLEDGE.md"), [
    "# Knowledge", "", "**Closed doors that are hardware facts** (measured)", "- MoE expert matvecs at 4 waves/WG already pass the slot cap; more waves lose.", "",
    "## Research round", "", "### T5 closed-door: A branch-free K loop in g_gemm_q8_0_store_m256 measured +0.4%, under the floor", "- Source: https://example.org/kloop", "",
    "### T6 closed-door: hd256 WMMA flash attention from global memory is slower", "- Source: https://example.org/fa", "",
  ].join("\n"));
  const cfg = resolveConfig({ workspace: ws, researchRounds: { enabled: true }, profile: { roofline: "bench/roofline.json", familyKinds: { "MoE experts decode": ["experts (active)"] }, families: [["MoE experts decode", "^g_moe_(gu|dn)_"], ["MoE experts prefill", "^g_moe_(ggu|gdn)_"], ["prefill GEMM", "^g_gemm_"], ["matvec q8_0", "^g_mv_q8_0"], ["attention", "attention"]] } } as any, { cwd: ws });
  updateState(cfg.stateDir, (st) => {
    st.champion = { label: "t2", hash: "h", pkg: path.join(cfg.stateDir, "pkgs", "abcdef1234"), pkgHash: "ph", metrics: { dec_tps: 100, pf8k_tps: 3200, dec32k_tps: 56 }, ts: "x" } as any;
  });
  const prof = path.join(cfg.stateDir, "profiles");
  fs.mkdirSync(prof, { recursive: true });
  const hal = (ks: Array<[string, number, number]>, meta: object, top?: object[]) =>
    [`dispatch_function_total=${ks.reduce((a, k) => a + k[2], 0)} ms`, ...ks.map(([n, c, ms]) => `  session=1 dispatch ${n} count=${c} total=${ms} ms avg=1 us`), JSON.stringify(meta), ...(top ? [JSON.stringify({ timeline: { window: "w", span_ms: 1, busy_ms: 1, busy_pct: 99, idle_ms: 0, dispatches: 1, small_gap_us: 5, idle_small_ms: 0, mean_gap_us: 1, host_gap_us: 50, host_gaps: { count: 0, total_ms: 0, pairs: [] }, top } })] : [])].join("\n");
  // Undrafted decode: 100 steps; MoE decode reads 0.6 GB/step in 6 ms -> 100 GB/s = 44% of 228 GB/s.
  fs.writeFileSync(path.join(prof, "abcdef1234.dec-d0-timeline.json"), JSON.stringify({ texts: [hal([["g_moe_gu_q4_k", 100, 600], ["g_mv_q8_0_k2048", 200, 300], ["g_head_select", 100, 100]], { scenario: "dec", requests: 1, prompt_tokens: 10, completion_tokens: 100, steps: 100, wall_ms: 1100, depth: 0 })] }));
  // An older pf8k profile (another build's numbers) and the newer timeline one: the newer wins.
  fs.writeFileSync(path.join(prof, "abcdef1234.pf8k.json"), JSON.stringify({ texts: [hal([["g_mv_q8_0_k2048", 10, 900]], { scenario: "pf8k", requests: 1, prompt_tokens: 8000, completion_tokens: 1, steps: 1, wall_ms: 1000 })] }));
  fs.utimesSync(path.join(prof, "abcdef1234.pf8k.json"), new Date(T0 - 86_400_000), new Date(T0 - 86_400_000));
  fs.writeFileSync(path.join(prof, "abcdef1234.pf8k-timeline.json"), JSON.stringify({ texts: [hal([["g_gemm_q8_0_store_m256", 340, 1000], ["g_moe_ggu_q4_k_k2048", 80, 800], ["g_attention_flash2", 10, 200]], { scenario: "pf8k", requests: 1, prompt_tokens: 8000, completion_tokens: 1, steps: 1, wall_ms: 2100 }, [
    { name: "g_gemm_q8_0_store_m256", count: 340, total_ms: 1000, min_us: 2900, mean_us: 2941, max_us: 3000, distinct_grids: 3 },
    { name: "g_moe_ggu_q4_k_k2048", count: 80, total_ms: 800, min_us: 4000, mean_us: 10000, max_us: 20000, distinct_grids: 1 },
  ])] }));
  fs.writeFileSync(path.join(prof, "otherpkg123.dec.json"), JSON.stringify({ texts: [hal([["g_x", 1, 999]], { scenario: "dec", requests: 1, prompt_tokens: 1, completion_tokens: 1, steps: 1, wall_ms: 1 })] }));
  if (lane) {
    const it = addItem(cfg.stateDir, "G8 PREFILL GEMMs: dense projections toward the compute roof", { metric: "pf8k_tps" });
    startItem(cfg.stateDir, it.id);
  }
  return cfg;
}

test("profileFocus: the champion's latest profile per scenario (family share, roofline fraction, hot-kernel verdicts); help ranked share x (1 - roof)", () => {
  const f = profileFocus(focusSetup(false));
  assert.match(f.text, /champion t2's latest profile per scenario/);
  assert.match(f.text, /dec-d0 \(1 run, 10\.00 ms\/step\):\n  MoE experts decode: 60\.0% of the step, roofline 44% \(family bandwidth\)/);
  assert.match(f.text, /pf8k \(1 run, timeline; pf8k_tps 3200\.0 = 40% of its prefill_8000 ceiling\):\n  prefill GEMM: 50\.0% of the step, roofline 40% \(scenario ceiling\)/);
  assert.doesNotMatch(f.text, /g_mv_q8_0_k2048: 900|g_x/, "the older pf8k profile and other packages are not read");
  assert.match(f.text, /MoE experts prefill: 40\.0% of the step, roofline 40% \(scenario ceiling\)\n    -> g_moe_ggu_q4_k_k2048: imbalanced: 5\.0x per-call spread/);
  assert.match(f.text, /matvec q8_0: 30\.0% of the step, roofline unknown/, "no ceiling for undrafted decode's other families");
  // Ranked: MoE decode 60 x (1 - 0.439) = 33.7; matvec 30 x (1 - unknown: 0) = 30 and prefill GEMM 50 x 0.6 = 30 (a tie
  // keeps profile order); MoE prefill 40 x 0.6 = 24. An unknown roofline counts as all headroom (shown as "1 - ?").
  assert.deepEqual(f.rows.slice(0, 4).map((r) => `${r.family}@${r.scenario} ${r.score.toFixed(1)}`), ["MoE experts decode@dec-d0 33.7", "matvec q8_0@dec-d0 30.0", "prefill GEMM@pf8k 30.0", "MoE experts prefill@pf8k 24.0"]);
  assert.match(f.text, /2\. matvec q8_0 in dec-d0: 30\.0% x \(1 - \?\) = 30\.0/);
  assert.equal(f.questions.length, 3);
  assert.match(f.questions[0], /^Where help is needed \(#1\): MoE experts decode is 60\.0% of dec-d0 at 44% of its roofline \(family bandwidth\)/);
  // Closed doors for those families: the MoE bullet and the K-loop block; not the attention one.
  assert.match(f.text, /## Closed doors in KNOWLEDGE\.md for these families \(never re-propose\)\nMoE experts decode:\n- MoE expert matvecs at 4 waves\/WG/);
  assert.match(f.text, /prefill GEMM:\n- T5 closed-door: A branch-free K loop in g_gemm_q8_0_store_m256 measured \+0\.4%, under the floor - Source/);
  assert.doesNotMatch(f.text, /T6 closed-door/);
});

test("profileFocus on the prefill lane weights prefill; roundBrief: user questions first, the help list as default questions only when none is pending", () => {
  const cfg = focusSetup(true);
  const f = profileFocus(cfg);
  assert.match(f.text, /the queue is on the prefill lane \(q1\), prefill weighted x 1\.5/);
  assert.deepEqual(f.rows.slice(0, 2).map((r) => `${r.family}@${r.scenario} ${r.score.toFixed(1)}`), ["prefill GEMM@pf8k 45.0", "MoE experts prefill@pf8k 36.0"]);
  const now = new Date(T0);
  const idle = roundBrief(cfg, [], now, true);
  assert.match(idle, /## Questions \(none asked: where the profiles say help is needed\)\n- Where help is needed \(#1\): prefill GEMM is 50\.0% of pf8k/);
  const asked = roundBrief(cfg, ["Why is pf32k flat? (user)"], now, false);
  assert.match(asked, /## Questions\n- Why is pf32k flat\? \(user\)\n\n/);
  assert.doesNotMatch(asked.split("## Questions")[1], /Where help is needed \(#/, "user questions come first: no default questions");
  assert.match(asked, /## Where help is needed/, "the help list is still in the brief");
});

test("profileFocus: no champion profile -> the brief keeps the old profile-top section", () => {
  const s = setup({ enabled: true });
  assert.equal(profileFocus(s.cfg).text, "");
  // A champion with no profile of its own: the most recently profiled package, labelled as such.
  const cfg = focusSetup(false);
  updateState(cfg.stateDir, (st) => void (st.champion = { ...st.champion!, label: "t3", pkg: path.join(cfg.stateDir, "pkgs", "fedcba9876") }));
  const t3 = profileFocus(cfg).text;
  assert.match(t3, /pf8k \(package abcdef1234: champion t3 has no pf8k profile yet\) \(1 run, timeline; pf8k_tps 3200\.0 = 40%/);
  assert.match(t3, /dec-d0 \(package abcdef1234: champion t3 has no dec-d0 profile yet\)/);
  assert.match(roundBrief(s.cfg, [], new Date(T0), true), /## Where the time goes \(profile top of the latest profiled trial\)\ng_ink_moe_gu_nvfp4 24\.9%/);
});
