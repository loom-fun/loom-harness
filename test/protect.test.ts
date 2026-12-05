// Protected files: matching, fingerprints, the trial refusing to keep a result judged by changed files,
// and the guard blocking edit tools on them.
//
//   node --test test/protect.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import guardExt from "../extensions/loom-guard.ts";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { bless, globToRegExp, isProtected, protectedFiles, verifyProtected } from "../lib/protect.ts";
import { readState } from "../lib/state.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

test("globs: * stays within a directory, ** crosses directories", () => {
  assert.ok(globToRegExp("bench/golden*.json").test("bench/golden_dev.json"));
  assert.ok(!globToRegExp("bench/*.json").test("bench/sub/x.json"));
  assert.ok(globToRegExp("bench/**/*.json").test("bench/sub/x.json"));
  assert.ok(globToRegExp("prof/gate_dev.sh").test("prof/gate_dev.sh"));
  assert.ok(isProtected("loom-distro.json", []), "the harness config is always protected");
  assert.ok(!isProtected("kit/gen.py", ["bench/*.json"]));
});

function ws() {
  const dir = tmp("prot-");
  fs.mkdirSync(path.join(dir, "bench", "llama_cache"), { recursive: true });
  fs.writeFileSync(path.join(dir, "bench", "golden_dev.json"), '{"a":1}');
  fs.writeFileSync(path.join(dir, "bench", "perf_log.jsonl"), "x");
  fs.mkdirSync(path.join(dir, "kit"));
  fs.writeFileSync(path.join(dir, "kit", "gen.py"), "v = 0\n");
  fs.writeFileSync(path.join(dir, "loom-distro.json"), "{}");
  return dir;
}

test("protected files are found by walking only from each pattern's fixed prefix", () => {
  const dir = ws();
  assert.deepEqual(protectedFiles(dir, ["bench/golden*.json"]), ["bench/golden_dev.json", "loom-distro.json"]);
});

test("the first check approves what it finds; a later change, addition or removal is reported", () => {
  const dir = ws();
  const state = path.join(dir, ".loom-distro");
  const pats = ["bench/golden*.json"];
  assert.deepEqual(verifyProtected(dir, state, pats), { changed: [], firstUse: true });
  assert.deepEqual(verifyProtected(dir, state, pats).changed, []);
  fs.writeFileSync(path.join(dir, "bench", "golden_dev.json"), '{"a":2}');
  fs.writeFileSync(path.join(dir, "bench", "golden_new.json"), "{}");
  assert.deepEqual(verifyProtected(dir, state, pats).changed, ["bench/golden_dev.json", "bench/golden_new.json"]);
  bless(dir, state, pats);
  fs.rmSync(path.join(dir, "bench", "golden_new.json"));
  assert.deepEqual(verifyProtected(dir, state, pats).changed, ["bench/golden_new.json"]);
});

test("a trial that would be kept is refused if a protected file changed, even through a script", async () => {
  const dir = ws();
  await defaultRunner("git", ["init", "-q"], { cwd: dir });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: dir });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: dir });
  const cfg = resolveConfig({ workspace: dir, source: ["kit"], protect: ["bench/golden*.json"], commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json', perf: "cat {pkg}/m.json" } }, { cwd: dir });
  const git = new Git(defaultRunner, dir, cfg.source);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  const deps = { cfg, run: defaultRunner, ledger: new Ledger(cfg.ledgerPath), git, probe, sleep: async () => {} };
  assert.equal((await loomTry(deps, { lever: "baseline", env: { TPS: "50" } })).status, "baseline");
  // the "optimization" quietly loosens the reference it is judged against
  fs.writeFileSync(path.join(dir, "kit", "gen.py"), "v = 1\n");
  fs.writeFileSync(path.join(dir, "bench", "golden_dev.json"), '{"a":"anything"}');
  const r = await loomTry(deps, { lever: "fast", env: { TPS: "56" } });
  assert.equal(r.status, "rejected");
  assert.match(r.cause!, /^integrity: protected files changed since they were approved \(bench\/golden_dev\.json\)/);
  assert.equal(readState(cfg.stateDir).champion!.label, "t1");
});

test("the guard blocks the edit tools on protected paths and lets ordinary source edits through", async () => {
  const dir = ws();
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ protect: ["bench/golden*.json"] }));
  const handlers: Record<string, Function[]> = {};
  const pi: any = { on: (e: string, f: Function) => (handlers[e] ??= []).push(f), registerCommand() {} };
  guardExt(pi);
  for (const h of handlers.session_start) h({}, { cwd: dir });
  const call = async (toolName: string, input: any) => {
    for (const h of handlers.tool_call) {
      const r = await h({ toolName, input, toolCallId: Math.random().toString() });
      if (r?.block) return r.reason as string;
    }
    return undefined;
  };
  assert.match((await call("edit", { path: "bench/golden_dev.json", edits: [] }))!, /bench\/golden_dev\.json is protected/);
  assert.match((await call("write", { path: path.join(dir, "loom-distro.json"), content: "{}" }))!, /loom-distro\.json is protected/);
  assert.match((await call("clone_block", { from: { path: "kit/gen.py" }, to: { path: "bench/golden_x.json" } }))!, /protected/);
  assert.equal(await call("edit", { path: "kit/gen.py", edits: [] }), undefined);
  assert.equal(await call("write", { path: "bench/perf_log.jsonl", content: "" }), undefined);
});

test("hidden paths: the agent's read tools and shell commands cannot reach the held-out prompts", async () => {
  const { hiddenHit } = await import("../lib/protect.ts");
  const h = ["/p/loom/heldout/heldout_prompts.json"];
  const cwd = "/p/loom/work/inkling2";
  assert.equal(hiddenHit(h, cwd, "read", { path: "../../heldout/heldout_prompts.json" }), h[0]);
  assert.equal(hiddenHit(h, cwd, "grep", { path: "/p/loom", pattern: "x" }), h[0], "a search above it would reach it");
  assert.equal(hiddenHit(h, cwd, "ls", { path: "/p/loom" }), undefined, "listing a parent shows only names");
  assert.equal(hiddenHit(h, cwd, "bash", { command: "cat ~/x/heldout_prompts.json" }), h[0]);
  assert.equal(hiddenHit(h, cwd, "job_start", { cmd: "python3 x.py /p/loom/heldout/heldout_prompts.json" }), h[0]);
  assert.equal(hiddenHit(h, cwd, "write", { path: "/p/loom/heldout/heldout_prompts.json" }), h[0], "nor overwrite them");
  assert.equal(hiddenHit(h, cwd, "read", { path: "loom-distro.json" }), undefined);
  assert.equal(hiddenHit([], cwd, "bash", { command: "cat heldout_prompts.json" }), undefined, "nothing hidden: nothing refused");
});
