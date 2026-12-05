// Publishable champions (quality.cleanChoices, lib/cleanchoices.ts, scripts/loom/register_choices.py): a kept trial whose
// build took registered choices from the environment gets them registered in the knowledge base and its package rebuilt
// clean, so a keep never leaves an unpublishable champion (t58: GEMM_M256_XCLAMP=1 -> generator.dirty_choices).
//
//   node --test test/clean-choices.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { readState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const SCRIPT = path.join(import.meta.dirname, "..", "scripts", "loom", "register_choices.py");

/** A stand-in knowledge base: two registered choices (no resolver: the lint is skipped). */
function kb(): string {
  const root = tmp("kb-");
  fs.writeFileSync(path.join(root, "choices.py"), `BY_ENV = {}
class C:
    def __init__(s, key, type, env, enc=("1", "0")):
        s.key, s.type, s.env, s.enc = key, type, env, enc
        BY_ENV[env] = s
C("k.knob", "bool", "KNOB")
C("k.swz", "int", "SWZ")
`);
  return root;
}

const register = (root: string, env: Record<string, string>, keys: string, evidence: string) => {
  const ef = path.join(tmp(), "env.json");
  fs.writeFileSync(ef, JSON.stringify(env));
  return spawnSync("python3", ["-B", SCRIPT, "--kb", root, "--slug", "s1", "--env-json", ef, "--keys", keys, "--evidence", evidence], { encoding: "utf-8" });
};

test("register_choices: creates the model node with typed values, updates a key in place on a later keep, refuses unknown keys", () => {
  const root = kb();
  const a = register(root, { KNOB: "1", SWZ: "4", OTHER: "x" }, "k.knob,k.swz", "t58 kept: pf8k +0.90%");
  assert.equal(a.status, 0, a.stderr);
  const p = path.join(root, "model", "s1", "scope.json");
  let node = JSON.parse(fs.readFileSync(p, "utf-8"));
  assert.deepEqual(node.match, { slug: ["s1"] });
  assert.deepEqual(node.choices, [{ set: { "k.knob": true, "k.swz": 4 }, evidence: "t58 kept: pf8k +0.90%" }]);
  assert.ok(fs.existsSync(path.join(root, "model", "s1", "README.md")));
  const b = register(root, { SWZ: "8" }, "k.swz", "t71 kept: pf2k +0.6%");
  assert.equal(b.status, 0, b.stderr);
  node = JSON.parse(fs.readFileSync(p, "utf-8"));
  assert.deepEqual(node.choices, [{ set: { "k.knob": true, "k.swz": 8 }, evidence: "t58 kept: pf8k +0.90% | t71 kept: pf2k +0.6%" }], "one rule per key, its evidence extended");
  assert.match(register(root, { X: "1" }, "k.unknown", "e").stderr, /k\.unknown is not a registered choice/);
  assert.match(register(root, {}, "k.knob", "e").stderr, /the trial's env has no KNOB/);
});

// A build that behaves like the kit's: KNOB set in the environment is dirty unless the model node registers k.knob.
async function setup(cleanChoices: Record<string, unknown> | undefined) {
  const root = kb();
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const node = path.join(root, "model", "s1", "scope.json");
  const build = [
    ": --slug s1",
    "mkdir -p {pkg}",
    'echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json',
    "echo program > {pkg}/llm.loom",
    `if [ -n "\${KNOB:-}" ] && ! grep -q '"k.knob"' ${node} 2>/dev/null; then d='["k.knob"]'; else d='[]'; fi`,
    'echo "{\\"generator\\": {\\"dirty_choices\\": $d}}" > {pkg}/llm_config.json',
  ].join(" && ");
  const cfg = resolveConfig({ workspace: ws, python: "/usr/bin/python3", noiseFloorPct: 1, commands: { build, perf: "cat {pkg}/m.json" }, ...(cleanChoices ? { quality: { cleanChoices: { ...cleanChoices, kb: root } } } : {}) }, { cwd: ws });
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const ledger = new Ledger(cfg.ledgerPath);
  const quiet = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 64 * 2 ** 30 };
  const { Trace } = await import("../lib/trace.ts");
  const deps = { cfg, run: defaultRunner, ledger, git, probe: quiet, trace: new Trace(cfg.traceDir, { session: "t" }), sleep: async () => {} };
  return { ws, cfg, ledger, deps, node, edit: (n: number) => fs.writeFileSync(path.join(ws, "kernel.py"), `v = ${n}\n`) };
}

test("a kept trial with an environment knob: registered in the model node, package rebuilt clean, champion swapped", async () => {
  const s = await setup({ enabled: true, slug: "s1" });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "xclamp", env: { TPS: "56", KNOB: "1" } });
  assert.equal(r.status, "kept", r.summary);
  const champ = readState(s.cfg.stateDir).champion!;
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(champ.pkg!, "llm_config.json"), "utf-8")).generator.dirty_choices, [], "the champion's package is clean");
  const row = s.ledger.latest("t2")!;
  assert.deepEqual(row.dirtyChoices, ["k.knob"], "the measured package was dirty");
  assert.notEqual(path.basename(champ.pkg!), row.conditions!.hash!.slice(0, 10), "a rebuilt package");
  assert.equal(fs.readFileSync(path.join(champ.pkg!, "m.json"), "utf-8"), '{"dec_tps": 56}\n', "built from the same source and env");
  const node = JSON.parse(fs.readFileSync(s.node, "utf-8"));
  assert.deepEqual(node.choices[0].set, { "k.knob": true });
  assert.match(node.choices[0].evidence, /^trial t2 \(xclamp\) kept .* vs t1: dec_tps \+12\.00%/);
  assert.ok(r.stages.some((x) => x.name === "publishable" && x.ok));
  assert.match(s.ledger.notes().map((n) => n.text).join("\n"), /champion t2: k\.knob registered .* rebuilt clean/);
});

test("unregister: a demoted keep's registration comes back out (rule removed, backup kept), and register_choices reports previous values", async () => {
  const { unregisterChoices } = await import("../lib/cleanchoices.ts");
  const s = await setup({ enabled: true, slug: "s1" });
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  assert.equal((await loomTry(s.deps, { lever: "xclamp", env: { TPS: "56", KNOB: "1" } })).status, "kept");
  assert.ok(fs.existsSync(path.join(s.cfg.stateDir, "kb-rules", "t2.json")), "the undo record is kept");
  const r = unregisterChoices(s.cfg, "t2");
  assert.deepEqual(r.changed, ["k.knob removed"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(s.node, "utf-8")).choices, []);
  assert.match(fs.readFileSync(`${s.node}.bak-unregister-t2`, "utf-8"), /k\.knob/);
  assert.ok(!fs.existsSync(path.join(s.cfg.stateDir, "kb-rules", "t2.json")));
  assert.deepEqual(unregisterChoices(s.cfg, "t2").changed, [], "a second run changes nothing");
});

test("unregister: a key goes back to the value an earlier keep set; without a record only the trial's own rules go, shared ones are reported", async () => {
  const { unregisterChoices } = await import("../lib/cleanchoices.ts");
  const root = kb();
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, quality: { cleanChoices: { enabled: true, slug: "s1", kb: root } } }, { cwd: ws });
  const node = path.join(root, "model", "s1", "scope.json");
  assert.equal(register(root, { KNOB: "1", SWZ: "4" }, "k.knob,k.swz", "trial t58 (a) kept").status, 0);
  const b = register(root, { SWZ: "8" }, "k.swz", "trial t71 (b) kept");
  const out = JSON.parse(b.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.prev, { "k.swz": 4 });
  fs.mkdirSync(path.join(cfg.stateDir, "kb-rules"), { recursive: true });
  fs.writeFileSync(path.join(cfg.stateDir, "kb-rules", "t71.json"), JSON.stringify({ node: out.node, evidence: "trial t71 (b) kept", set: out.set, prev: out.prev }));
  assert.deepEqual(unregisterChoices(cfg, "t71").changed, ["k.swz back to 4"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(node, "utf-8")).choices, [{ set: { "k.knob": true, "k.swz": 4 }, evidence: "trial t58 (a) kept" }]);
  // No record (registered before records existed, like qwen35 t68): the rule only t68 vouches for goes; a shared one stays.
  const doc = JSON.parse(fs.readFileSync(node, "utf-8"));
  doc.choices.push({ set: { "k.fused": true }, evidence: "trial t68 (wy) kept" });
  doc.choices[0].evidence += " | trial t68 (wy) kept";
  fs.writeFileSync(node, JSON.stringify(doc));
  const r = unregisterChoices(cfg, "t68");
  assert.deepEqual(r.changed, ["k.fused removed"]);
  assert.match(r.manual.join(), /k\.knob, k\.swz is shared with other trials \(trial t58\): edit by hand/);
  assert.deepEqual(JSON.parse(fs.readFileSync(node, "utf-8")).choices.map((c: { set: object }) => Object.keys(c.set)), [["k.knob", "k.swz"]]);
});

test("cleanChoices off: the keep stands and an unpublishable event says what to do", async () => {
  const s = await setup(undefined);
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(s.deps, { lever: "xclamp", env: { TPS: "56", KNOB: "1" } });
  assert.equal(r.status, "kept");
  assert.match(fs.readFileSync(path.join(s.cfg.stateDir, "events.jsonl"), "utf-8"), /"type":"unpublishable","text":"champion t2 xclamp: its package took k\.knob from the environment/);
  assert.ok(!fs.existsSync(s.node));
});

test("a clean step that cannot run (a missing python) leaves the keep standing and raises unpublishable", async () => {
  const s = await setup({ enabled: true, slug: "s1" });
  const deps = { ...s.deps, cfg: { ...s.cfg, python: "/nonexistent/python" } };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });
  s.edit(1);
  const r = await loomTry(deps, { lever: "xclamp", env: { TPS: "56", KNOB: "1" } });
  assert.equal(r.status, "kept", r.summary);
  assert.match(fs.readFileSync(path.join(s.cfg.stateDir, "events.jsonl"), "utf-8"), /"type":"unpublishable","text":"champion t2 xclamp: .*Making it clean failed: could not run/);
});

test("the clean rebuild's knowledge base: cleanChoices.kb, else the build's LOOM_KB_ROOT (qwen35: t13/t16/t17 stayed dirty), else skillsDir/loom-kb", async () => {
  const { cleanKb } = await import("../lib/cleanchoices.ts");
  const ws = tmp("ws-");
  const cfg = (raw: Record<string, any>) => resolveConfig({ workspace: ".", skillsDir: "/sk", ...raw }, { cwd: ws });
  const build = "LOOM_RDNA4=1 LOOM_KB_ROOT={workspace}/ref/skills_9df25ce9/skills/loom-kb {python} {src}/kit/build.py {workspace}/cfg.json {pkg} --slug s";
  assert.equal(cleanKb(cfg({ commands: { build }, quality: { cleanChoices: { enabled: true, slug: "s" } } })), path.join(ws, "ref/skills_9df25ce9/skills/loom-kb"));
  assert.equal(cleanKb(cfg({ commands: { build }, quality: { cleanChoices: { enabled: true, slug: "s", kb: "/explicit/kb" } } })), "/explicit/kb");
  assert.equal(cleanKb(cfg({ commands: { build: "LOOM_KB_ROOT='/q/kb' python b.py --slug s" } })), "/q/kb");
  assert.equal(cleanKb(cfg({ commands: { build: "python b.py --slug s" } })), "/sk/loom-kb");
  assert.equal(cleanKb(cfg({ commands: { build: "LOOM_KB_ROOT=$KB python b.py" } })), "/sk/loom-kb", "an unresolvable value is not guessed");
});

test("programDiff ignores what a finish writes into a package after its build (card files in, gen/ out); a program change still counts", async () => {
  const { programDiff } = await import("../lib/cleanchoices.ts");
  const mk = (files: Record<string, string>) => {
    const d = tmp("pkg-");
    for (const [f, c] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(d, f)), { recursive: true });
      fs.writeFileSync(path.join(d, f), c);
    }
    return d;
  };
  const measured = mk({ "program/llm.loom": "p", "model.json": "m", "info.json": "{}", "README.md": "r", "REPORT.md": "R" });
  const clean = mk({ "program/llm.loom": "p", "model.json": "m", "gen/flash2.loom": "g" });
  assert.deepEqual(programDiff(measured, clean), []);
  fs.writeFileSync(path.join(clean, "program", "llm.loom"), "q");
  assert.deepEqual(programDiff(measured, clean), ["program/llm.loom"]);
});
