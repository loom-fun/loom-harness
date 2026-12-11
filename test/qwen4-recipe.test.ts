// The qwen4 worked recipe (templates/recipes/qwen4/): recipe JSON validity, the bench adapter's LOOM_PAIR lines from
// recorded perf.py outputs (--replay, nothing served), the gate adapter's LOOM_GATE lines, and the stage script with a
// local stand-in for ssh and for the lab CLI.
//
//   node --test test/qwen4-recipe.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { resolveConfig } from "../lib/config.ts";
import { higherIsBetter } from "../lib/stats.ts";
import { tmp } from "./helpers.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIR = path.join(ROOT, "templates", "recipes", "qwen4");
const FIX = path.join(ROOT, "test", "fixtures", "qwen4-abba");
const recipeFile = JSON.parse(fs.readFileSync(path.join(DIR, "recipe.json"), "utf-8"));
const example = JSON.parse(fs.readFileSync(path.join(DIR, "workspace-config.example.json"), "utf-8"));

const py = (args: string[]) => spawnSync("python3", ["-I", ...args], { encoding: "utf-8" });
const pairsOf = (out: string) => out.split("\n").filter((l) => l.startsWith("LOOM_PAIR ")).map((l) => JSON.parse(l.slice(10)));
const fixtureOut = () => {
  const d = tmp("q4abba-");
  for (const f of fs.readdirSync(FIX)) if (f.endsWith(".jsonl")) fs.copyFileSync(path.join(FIX, f), path.join(d, f));
  return d;
};

// loom_submit's own placeholders (docs/submit.md); everything else must come from the box's vars.
const OWN = new Set(["commit", "champion", "candDir", "championDir", "trial", "lane", "pairs", "offset", "out", "candEnv"]);

test("recipe.json: both recipes are complete, their metrics and gates agree, and every placeholder is filled by someone", () => {
  const { recipes } = recipeFile.submit;
  assert.deepEqual(Object.keys(recipes).sort(), ["default", "windows"]);
  const linux = example.boxes.map((b: any) => b.name);
  for (const [key, r] of Object.entries<any>(recipes)) {
    assert.ok(["local", "safeRun", "boxjob", "cli"].includes(r.transport), `${key}: transport`);
    for (const f of ["stage", "candDir"]) assert.equal(typeof r[f], "string", `${key}: ${f}`);
    assert.match(r.bench.cmd, /\{pairs\}/);
    assert.match(r.bench.cmd, /\{offset\}/);
    assert.match(r.bench.cmd, /\{candEnv\}/);
    assert.ok(r.bench.primary.length && r.bench.primary.every((m: string) => r.bench.metrics.includes(m)), `${key}: primary within metrics`);
    assert.ok(r.bench.looks.every((n: number, i: number, a: number[]) => n > 0 && (i === 0 || n > a[i - 1])), `${key}: looks ascend`);
    assert.ok(Math.max(...r.bench.looks) >= 3, `${key}: the verdict can resolve (3+ pairs)`);
    const gates = r.gates.map((g: any) => g.name);
    assert.ok(r.keep.requireGates.every((g: string) => gates.includes(g)), `${key}: required gates exist`);
    assert.ok(r.keep.noiseFloorPct > 0 && r.keep.maxRegressPct > r.keep.noiseFloorPct);
    const vars = r.transport === "cli" ? example.cli.machines[r.box]?.vars : example.boxes.find((b: any) => b.name === r.box)?.vars;
    assert.ok(vars, `${key}: the example config has ${r.box}`);
    if (r.transport === "cli") assert.ok(example.gpuLocks.lockOnly.includes(r.box), `${key}: a cli machine is a lock-only GPU`);
    else assert.ok(linux.includes(r.box));
    const used = new Set([...JSON.stringify(r).matchAll(/\{(\w+)\}/g)].map((m) => m[1]));
    for (const p of used) assert.ok(OWN.has(p) || p in vars, `${key}: {${p}} is neither loom_submit's nor in ${r.box}'s vars`);
  }
});

test("the example cli machine resolves in config", () => {
  const cfg = resolveConfig(example, { cwd: tmp("q4cfg-") });
  const m = cfg.cli.machines["win-1"];
  assert.deepEqual(m.start.slice(0, 2), ["mylab", "job"]);
  assert.ok(new RegExp(m.exitPattern!, "m").test("tail\njob t1-bench exited 0"));
  assert.equal(cfg.cli.waitChunkS, 600);
});

test("bench adapter: recorded perf.py outputs become one LOOM_PAIR per pair, in ABBA order, with the lanes' metrics", () => {
  const out = fixtureOut();
  const r = py([path.join(DIR, "qwen4_abba.py"), "--replay", "--out", out, "--pairs", "2"]);
  assert.equal(r.status, 0, r.stderr);
  const pairs = pairsOf(r.stdout);
  assert.deepEqual(pairs.map((p) => p.order), ["AB", "BA"]);
  const a1 = JSON.parse(fs.readFileSync(path.join(FIX, "A1_prose_g.jsonl"), "utf-8"));
  const b2 = JSON.parse(fs.readFileSync(path.join(FIX, "B2_struct_s.jsonl"), "utf-8"));
  assert.equal(pairs[0].champion.decode_tps_short, a1.decode_tps);
  assert.equal(pairs[0].champion.prefill_tps_2k, a1.prefill[1].prefill_tps);
  assert.equal(pairs[1].candidate.decode_tps_code_sampled, b2.decode_tps_code);
  const keys = Object.keys(pairs[0].champion).sort();
  for (const k of ["decode_tps_short", "decode_tps_2k", "decode_tps_32k", "decode_tps_code", "decode_tps_math", "decode_tps_tool", "decode_tps_short_sampled", "decode_tps_32k_sampled", "c4_agg_tps", "c4_agg_tps_sampled", "prefill_tps_1k", "prefill_tps_8k", "prefill_tps_32k"]) assert.ok(keys.includes(k), k);
  assert.deepEqual(Object.keys(pairs[0].candidate).sort(), keys, "both arms report the same metrics");
  assert.ok(keys.every((k) => higherIsBetter(k)), "every metric reads as higher is better (no trailing _s, _ms)");
  const metrics = recipeFile.submit.recipes.default.bench.metrics;
  assert.ok(keys.every((k) => metrics.includes(k)), "the recipe lists every metric the adapter prints");
  const summary = JSON.parse(fs.readFileSync(path.join(out, "summary.json"), "utf-8"));
  assert.deepEqual(summary.rows.decode_tps_short.pair_pcts, [2.1, 2.11]);
});

test("bench adapter: --offset continues the ABBA order across looks; a missing leg ends the pairs there", () => {
  const out = fixtureOut();
  const r = py([path.join(DIR, "qwen4_abba.py"), "--replay", "--out", out, "--pairs", "1", "--offset", "1"]);
  assert.deepEqual(pairsOf(r.stdout).map((p) => p.order), ["BA"], "the second pair of a run is B then A");
  fs.rmSync(path.join(out, "B2_prose_g.jsonl"));
  for (const f of fs.readdirSync(out)) if (f.startsWith("B2_")) fs.rmSync(path.join(out, f));
  const r2 = py([path.join(DIR, "qwen4_abba.py"), "--replay", "--out", out, "--pairs", "3"]);
  assert.equal(pairsOf(r2.stdout).length, 1);
  const bad = py([path.join(DIR, "qwen4_abba.py"), "--out", out, "--champion", "a", "--candidate", "b", "--skills-root", "s", "NOEQUALS"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /K=V/);
});

test("gate adapter: a full50 report is one LOOM_GATE line with the checks counted; exit 1 when it fails", () => {
  const pass = py([path.join(DIR, "qwen4_gate.py"), "report", "--name", "full50", "--report", path.join(FIX, "gate_full50_pass.json")]);
  assert.equal(pass.status, 0);
  assert.equal(pass.stdout.trim(), 'LOOM_GATE {"name":"full50","pass":true,"detail":"280/280 checks"}');
  const fail = py([path.join(DIR, "qwen4_gate.py"), "report", "--name", "full50", "--report", path.join(FIX, "gate_full50_fail.json")]);
  assert.equal(fail.status, 1);
  const line = JSON.parse(fail.stdout.trim().slice(10));
  assert.equal(line.pass, false);
  assert.equal(line.detail, "279/280 checks; failed: case9_features_vision_stop_boundaries");
});

test("gate adapter: check_pkg passes on exit 0 and fails otherwise; a full50 run with no report prints no line (a crash)", () => {
  const scripts = tmp("q4scripts-");
  const pkg = tmp("q4pkg-");
  for (const [code, want] of [[0, true], [3, false]] as const) {
    fs.writeFileSync(path.join(scripts, "check_pkg.py"), `import sys\nprint("checked", sys.argv[1])\nsys.exit(${code})\n`);
    const r = py([path.join(DIR, "qwen4_gate.py"), "check_pkg", "--pkg", pkg, "--scripts", scripts]);
    const line = JSON.parse(r.stdout.trim().split("\n").at(-1)!.slice(10));
    assert.equal(line.pass, want);
    assert.equal(line.name, "check_pkg");
    assert.equal(r.status, want ? 0 : 1);
  }
  fs.writeFileSync(path.join(scripts, "gate_hybrid_routing.py"), "import sys\nsys.exit(4)\n");
  const crash = py([path.join(DIR, "qwen4_gate.py"), "full50", "--pkg", pkg, "--scripts", scripts, "--out", tmp("q4gate-")]);
  assert.equal(crash.status, 4);
  assert.ok(!crash.stdout.includes("LOOM_GATE"));
});

function gitRepo() {
  const repo = tmp("q4repo-");
  const git = (...a: string[]) => spawnSync("git", ["-C", repo, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf-8" });
  git("init", "-q");
  fs.mkdirSync(path.join(repo, "pkg", "program"), { recursive: true });
  fs.mkdirSync(path.join(repo, "scripts"));
  fs.writeFileSync(path.join(repo, "pkg", "model.json"), "{}");
  fs.writeFileSync(path.join(repo, "pkg", "program", "k.loom"), "kernel");
  fs.writeFileSync(path.join(repo, "scripts", "check_pkg.py"), "pass");
  fs.writeFileSync(path.join(repo, "README.md"), "not staged");
  git("add", "-A");
  git("commit", "-qm", "c1");
  return { repo, sha: git("rev-parse", "HEAD").stdout.trim() };
}

test("stage.sh ssh: a commit's pkg and scripts land in DEST with the weights linked and the adapters added; the second call is cached", () => {
  const { repo, sha } = gitRepo();
  const box = tmp("q4box-");
  const weights = tmp("q4w-");
  const dest = path.join(box, "submit", sha);
  const stage = () => spawnSync("bash", [path.join(DIR, "stage.sh"), "ssh", "--ssh", "bash -c", "--repo", repo, "--commit", sha.slice(0, 8), "--dest", dest, "--param-src", weights], { encoding: "utf-8" });
  const r = stage();
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, new RegExp(`STAGED ${sha} at`));
  assert.equal(fs.readFileSync(path.join(dest, "pkg", "program", "k.loom"), "utf-8"), "kernel");
  assert.ok(fs.existsSync(path.join(dest, "scripts", "check_pkg.py")));
  assert.ok(!fs.existsSync(path.join(dest, "README.md")), "only pkg and scripts");
  assert.equal(fs.readlinkSync(path.join(dest, "pkg", "parameter")), weights);
  assert.ok(fs.existsSync(path.join(dest, "submit", "qwen4_abba.py")) && fs.existsSync(path.join(dest, "submit", "qwen4_gate.py")));
  assert.equal(fs.readFileSync(path.join(dest, ".loom-staged"), "utf-8").trim(), sha);
  assert.ok(!fs.existsSync(`${dest}.part`));
  fs.writeFileSync(path.join(dest, "pkg", "marker"), "kept");
  const again = stage();
  assert.match(again.stdout, /\(cached\)/);
  assert.ok(fs.existsSync(path.join(dest, "pkg", "marker")), "a cached stage does not copy again");
});

test("stage.sh ssh: an empty --tokenizer (the recipe's '{tokenizer}' with the var empty) stages without a tokenizer link", () => {
  const { repo, sha } = gitRepo();
  const dest = path.join(tmp("q4box-"), "submit", sha);
  const r = spawnSync("bash", [path.join(DIR, "stage.sh"), "ssh", "--ssh", "bash -c", "--repo", repo, "--commit", sha, "--dest", dest, "--param-src", tmp("q4w-"), "--tokenizer", ""], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!fs.existsSync(path.join(dest, "pkg", "tokenizer.json")));
  const last = spawnSync("bash", [path.join(DIR, "stage.sh"), "ssh", "--ssh", "bash -c", "--repo", repo, "--commit", sha, "--dest", dest, "--param-src", tmp("q4w-"), "--tokenizer"], { encoding: "utf-8" });
  assert.equal(last.status, 0, `a trailing --tokenizer with no value: ${last.stderr}`);
});

test("stage.sh cli: cached when the machine has the commit; otherwise ships it and sends one copy script with the adapters", () => {
  const { repo, sha } = gitRepo();
  const bin = tmp("q4bin-");
  const log = path.join(bin, "calls.log");
  // A stand-in lab CLI: `exec` reads its script from stdin; the first exec (the cache probe) answers per CACHED.
  fs.writeFileSync(path.join(bin, "mylab"), `#!/usr/bin/env bash\necho "$@" >> ${log}\nif [ "$1" = exec ]; then n=$(ls ${bin}/script.* 2>/dev/null | wc -l); cat > ${bin}/script.$n; if [ $n = 0 ]; then exit \${CACHED:-1}; fi; fi\nexit 0\n`, { mode: 0o755 });
  const run = (env: Record<string, string>) =>
    spawnSync("bash", [path.join(DIR, "stage.sh"), "cli", "--ship", `bash ${bin}/mylab ship RUN --repo {repo} --ref {commit}`, "--exec", `bash ${bin}/mylab exec RUN`, "--src", "D:\\runs\\RUN\\src", "--repo", repo, "--commit", sha, "--dest", "D:\\loom\\submit\\lane\\c1", "--param-src", "D:\\weights\\parameter"], { encoding: "utf-8", env: { ...process.env, ...env } });
  const cached = run({ CACHED: "0" });
  assert.equal(cached.status, 0, cached.stderr);
  assert.match(cached.stdout, /\(cached\)/);
  assert.ok(!fs.readFileSync(log, "utf-8").includes("ship"));
  for (const f of fs.readdirSync(bin)) if (f.startsWith("script.") || f === "calls.log") fs.rmSync(path.join(bin, f));
  const fresh = run({});
  assert.equal(fresh.status, 0, fresh.stderr);
  const calls = fs.readFileSync(log, "utf-8").trim().split("\n");
  assert.deepEqual(calls, ["exec RUN", `ship RUN --repo ${repo} --ref ${sha}`, "exec RUN"]);
  const script = fs.readFileSync(path.join(bin, "script.1"), "utf-8");
  assert.match(script, /robocopy "\$src\\\$d" "\$part\\\$d" \/E \/XD parameter/);
  assert.match(script, /foreach \(\$d in 'pkg','scripts'\)/);
  assert.match(script, /mklink \/J "\$part\\pkg\\parameter" 'D:\\weights\\parameter'/);
  assert.match(script, new RegExp(`Set-Content -Path "\\$part\\\\.loom-staged" -Value '${sha}'`));
  const b64 = /qwen4_abba\.py", \[Convert\]::FromBase64String\('([^']+)'\)/.exec(script)![1];
  assert.equal(Buffer.from(b64, "base64").toString("utf-8"), fs.readFileSync(path.join(DIR, "qwen4_abba.py"), "utf-8"));
});
