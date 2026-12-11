// Shadow mode for loom_submit's verdict (lib/shadow.ts, tools/submit-shadow.mjs): the keep rule over pairs, lever rows
// and their evidence files, the qwen4 example converters (templates/recipes/qwen4/shadow-converters.mjs) over every
// result shape the lanes wrote, and the report, on a fixture workspace.
//
//   node --test test/shadow.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { type Pair, leverRows, recipeVerdict, ruleFromRecipe, shadowCounts, shadowItems, shadowReport, signVerdict } from "../lib/shadow.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const CONV = path.join(ROOT, "templates", "recipes", "qwen4", "shadow-converters.mjs");
const RECIPE = path.join(ROOT, "templates", "recipes", "qwen4", "recipe.json");
const { converters, normName, entryPairs } = await import(CONV);
const rule = ruleFromRecipe(JSON.parse(fs.readFileSync(RECIPE, "utf-8")).submit.recipes.windows);

/** The fixture workspace in a temp dir (its state dir is .loom-distro there), with RESULTS made an absolute path. */
function workspace() {
  const ws = tmp("shadow-ws-");
  fs.cpSync(path.join(ROOT, "test", "fixtures", "shadow-ws", "state"), path.join(ws, ".loom-distro"), { recursive: true });
  const ledger = path.join(ws, ".loom-distro", "experiments.jsonl");
  fs.writeFileSync(ledger, fs.readFileSync(ledger, "utf-8").replaceAll("RESULTS/", `${ws}/.loom-distro/results/`));
  return ws;
}

/** n pairs whose metrics move by the given percent (a little jitter so the interval is finite). */
const pairs = (moves: Record<string, number>, n = 3): Pair[] =>
  Array.from({ length: n }, (_, i) => ({
    order: i % 2 ? "BA" : "AB",
    champion: Object.fromEntries(Object.keys(moves).map((k) => [k, 100])),
    candidate: Object.fromEntries(Object.entries(moves).map(([k, p]) => [k, 100 * (1 + (p + (i - 1) * 0.02) / 100)])),
  }));

test("keep needs every primary metric resolved better, nothing down past maxRegressPct and the gates; decide() alone needs one", () => {
  const r = { primary: ["a", "b"], noiseFloorPct: 0.5, maxRegressPct: 2, requireGates: ["full50"] };
  const pass = [{ name: "full50", pass: true }];
  assert.equal(recipeVerdict(pairs({ a: 2, b: 2 }), r, pass).verdict, "kept");
  const partial = recipeVerdict(pairs({ a: 2, b: 0.1 }), r, pass);
  assert.equal(partial.verdict, "rejected");
  assert.match(partial.reason, /not every primary metric gained: b/);
  assert.equal(recipeVerdict(pairs({ a: 2, b: 0.1 }), r, pass, { allPrimary: false }).verdict, "kept");
  const regress = recipeVerdict(pairs({ a: 2, b: 2, c_tps: -2.5 }), r, pass);
  assert.equal(regress.verdict, "rejected");
  assert.match(regress.reason, /c_tps down -2\.\d+% \[.*\], confidently more than keep\.maxRegressPct 2%/, "loom_submit's judgeLook: a confident regression");
  assert.match(recipeVerdict(pairs({ a: 2, b: 2 }), r, [{ name: "full50", pass: false, detail: "279/280" }]).reason, /gate full50 failed \(279\/280\)/);
  const noGate = recipeVerdict(pairs({ a: 2, b: 2 }), r, []);
  assert.equal(noGate.verdict, "kept");
  assert.equal(noGate.gate, "n/a");
  assert.match(noGate.reason, /gates full50 not on record/);
  assert.equal(recipeVerdict(pairs({ a: 0.05, b: 0.05 }), r, pass).verdict, "rejected", "a gain inside the floor is no gain");
  assert.match(recipeVerdict(pairs({ a: 0.05, b: 0.05 }), r, pass).reason, /^no gain/);
  const two = recipeVerdict(pairs({ a: 2, b: 2 }, 2), r, pass);
  assert.equal(two.verdict, "inconclusive", "two pairs cannot resolve anything");
  const file = recipeVerdict(pairs({ x: 2 }), r, pass);
  assert.deepEqual([file.primaryFrom, file.primary], ["file", ["x"]], "none of the recipe's primaries measured: the file's own metrics");
  assert.equal(signVerdict(pairs({ a: 0.1, b: 0.1 }, 2), r), "kept", "the lanes' rule of thumb: every pair up");
  assert.equal(signVerdict(pairs({ a: 0.1, b: -0.1 }, 2), r), "rejected");
});

test("lever rows name their local evidence files: relative, absolute, in the order named; remote and missing ones are dropped", () => {
  const ws = workspace();
  const rows = leverRows(ws);
  assert.deepEqual(rows.map((r) => r.lever), ["win", "abba2", "pcts", "legs", "vision", "micro", "open"]);
  const byLever = Object.fromEntries(rows.map((r) => [r.lever, r.files.map((f) => path.basename(f))]));
  assert.deepEqual(byLever.abba2, ["abba_summary.json"], "remote:/data/x/summary.json is not a local file");
  assert.deepEqual(byLever.pcts, ["pcts_ab3.json"], "an absolute artifact path");
  assert.deepEqual(byLever.open, []);
  assert.deepEqual(leverRows(tmp("no-ledger-")), []);
});

test("qwen4 converters: lane row names map onto the bench adapter's; latency rows get _ms; every pair shape is read", () => {
  const names: Array<[string, string]> = [
    ["short_g", "decode_tps_short"], ["short_s", "decode_tps_short_sampled"], ["2k_greedy", "decode_tps_2k"], ["2k_sampled", "decode_tps_2k_sampled"],
    ["decode_tps_g", "decode_tps_short"], ["decode_tps_32k_s", "decode_tps_32k_sampled"], ["decode_tps_code_sg", "decode_tps_code"], ["decode_tps_code_ss", "decode_tps_code_sampled"],
    ["dec_code", "decode_tps_code"], ["agg_tps_c4g", "c4_agg_tps"], ["agg_tps_c4s", "c4_agg_tps_sampled"], ["c16_s", "c16_sampled"], ["pf8k", "pf8k"], ["1x448_ms", "1x448_ms"],
  ];
  for (const [lane, want] of names) assert.equal(normName(lane), want, lane);
  assert.equal(normName("img1_448", { A: [190, 188], B: [185, 186], gain_pct: 1.6 }), "img1_448_ms", "lower values with a positive gain: latency");
  assert.equal(normName("c16_g", { A: [400, 401], B: [404, 405], gain_pct: 1.0 }), "c16");
  assert.deepEqual(entryPairs({ a1: 1, b1: 2, b2: 3, a2: 4 }), [[1, 2], [4, 3]]);
  assert.deepEqual(entryPairs({ A1: 1, B1: 2 }), [[1, 2]]);
  assert.deepEqual(entryPairs({ baseline_all: [1, 2], candidate_all: [3, 4] }), [[1, 3], [2, 4]]);
  assert.deepEqual(entryPairs({ st: [1], cd: [2] }), [[1, 2]]);
  assert.deepEqual(entryPairs({ stack_reps: [10, 11], v2_reps: [9, 10] }), [[10, 9], [11, 10]]);
  assert.deepEqual(entryPairs({ pair_pcts: [1, -1] }), [[100, 101], [100, 99]]);
  assert.equal(entryPairs({ base: 1, cand: 2, pairs: 3 }), undefined, "means only");
  const ab = converters.find((c: any) => c.name === "qwen4-ab");
  const legs = ab.pairs({ legs: [{ arm: "A", m: { c64_g: 800 } }, { arm: "B", m: { c64_g: 808 } }] });
  assert.deepEqual(legs, [{ order: "AB", champion: { c64: 800 }, candidate: { c64: 808 } }]);
  assert.deepEqual(ab.pairs({ legs: { A1: { "2k_g": { tps: 70 } }, B1: { "2k_g": { tps: 71 } } } })[0].candidate, { decode_tps_2k: 71 });
  assert.equal(ab.pairs({ overall_pass: true, case1_solo: {} }), undefined);
  assert.deepEqual(ab.related("/x/conc_ab3.json"), ["/x/conc_full50.json"]);
});

test("the replay over a workspace: verdicts, counts and the report with every disagreement and its evidence", () => {
  const ws = workspace();
  const items = shadowItems([ws], converters, rule);
  const by = Object.fromEntries(items.map((it) => [it.row.lever, it]));
  assert.equal(by.win.strict!.verdict, "kept");
  assert.equal(by.win.strict!.gate, "pass", "the gate report beside the A/B (a sibling file) counts");
  assert.deepEqual(by.win.strict!.primary, ["decode_tps_short", "decode_tps_2k", "decode_tps_code"]);
  assert.equal(by.abba2.pairs.length, 2);
  assert.equal(by.abba2.strict!.verdict, "inconclusive");
  assert.equal(by.abba2.signs, "kept");
  assert.equal(by.pcts.strict!.verdict, "rejected");
  assert.match(by.pcts.strict!.reason, /decode_tps_32k down -3\.\d+%/);
  assert.equal(by.legs.strict!.verdict, "rejected");
  assert.deepEqual(by.legs.gates, [{ name: "full50", pass: false }]);
  assert.deepEqual(Object.keys(by.legs.pairs[0].champion).sort(), ["c16", "c16_sampled"], "ready_s is not a metric");
  assert.equal(by.vision.strict!.verdict, "rejected");
  assert.match(by.vision.strict!.reason, /^worse: 1x448_ms \+3\.\d+%/, "a latency up is worse (raw delta, judged lower-is-better)");
  assert.equal(by.micro.pairs.length, 0);
  assert.deepEqual(shadowCounts(items), { levers: 7, replayed: 5, agree: 3, disagree: 1, recipeInconclusive: 1, laneUndecided: 0 });
  const report = shadowReport(items, { rule, title: "fixture" });
  assert.match(report, /^# fixture/);
  assert.match(report, /## Disagreements \(1\)\n\n- \*\*shadow-ws-\w+ \/ pcts\*\*: lane kept, recipe rejected/);
  assert.match(report, /## Recipe inconclusive where the lane decided \(1\)\n\n- \*\*[^*]+ \/ abba2\*\*/);
  assert.match(report, /\| agreement where both decided \| 75% \|/);
  assert.match(report, /- [\w-]+ \/ micro \(rejected\): microbench.json not read as pairs/);
});

test("tools/submit-shadow.mjs: converters and recipe from files, a report file, counts on stdout", () => {
  const ws = workspace();
  const out = path.join(tmp("shadow-out-"), "report.md");
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "tools", "submit-shadow.mjs"), "--converters", CONV, "--recipe", `${RECIPE}:windows`, "--out", out, ws], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /7 lever rows, 5 with pairs: agree 3, disagree 1, recipe inconclusive 1, lane undecided 0/);
  assert.match(fs.readFileSync(out, "utf-8"), /## Disagreements \(1\)/);
  const bad = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", path.join(ROOT, "tools", "submit-shadow.mjs"), "--recipe", RECIPE, ws], { encoding: "utf-8" });
  assert.equal(bad.status, 2);
});
