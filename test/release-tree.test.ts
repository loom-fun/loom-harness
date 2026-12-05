// lib/release.ts releaseTree: the release command runs in a clean git worktree at the champion's commit, with the prepared
// (gitignored) release inputs copied in, so other agents' edits in the shared workspace do not block it.
//
//   node --test test/release-tree.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Ledger } from "../lib/ledger.ts";
import { release } from "../lib/release.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

async function workspace(releaseTree?: Record<string, unknown>) {
  const ws = path.join(tmp("ws-"), "inkling2");
  fs.mkdirSync(ws);
  const git = (...a: string[]) => defaultRunner("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...a], { cwd: ws });
  await git("init", "-q");
  fs.writeFileSync(path.join(ws, ".gitignore"), "pub/\nbench/\n.loom-distro/\n");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "rules\n");
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 1\n");
  await git("add", "-A");
  await git("commit", "-qm", "champion t9");
  const commit = (await git("rev-parse", "HEAD")).stdout.trim();
  // Later: other agents' work in the shared tree, one file modified and one staged, and a newer commit.
  fs.writeFileSync(path.join(ws, "NOTES.md"), "n\n");
  await git("add", "NOTES.md");
  await git("commit", "-qm", "notes");
  fs.writeFileSync(path.join(ws, "AGENTS.md"), "rules, edited by another agent\n");
  fs.writeFileSync(path.join(ws, "GATES_CHANGELOG.md"), "staged\n");
  await git("add", "GATES_CHANGELOG.md");
  // loom_finish prepared the release inputs (gitignored).
  fs.mkdirSync(path.join(ws, "pub", "program"), { recursive: true });
  fs.writeFileSync(path.join(ws, "pub", "info.json"), '{"repo": "loom-fun/x"}\n');
  fs.writeFileSync(path.join(ws, "pub", "program", "llm.loom"), "prog\n");
  fs.mkdirSync(path.join(ws, "bench"));
  fs.writeFileSync(path.join(ws, "bench", "ev_gates_lc.json"), "{}\n");
  const out = path.join(ws, "..", "seen");
  const dev = `pwd > ${out}.cwd; git -C {tree} status --porcelain --untracked-files=no > ${out}.status; git -C {tree} rev-parse HEAD > ${out}.head; cat {tree}/pub/info.json {tree}/pub/program/llm.loom {tree}/bench/ev_gates_lc.json > ${out}.pub 2>&1; true`;
  const cfg = resolveConfig({ workspace: ws, commands: { release: { dev } }, ...(releaseTree ? { releaseTree } : {}) }, { cwd: ws });
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t9", hash: "h", commit, metrics: {}, ts: new Date().toISOString() } as any;
  });
  new Ledger(cfg.ledgerPath).append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t9" });
  const read = (k: string) => fs.readFileSync(`${out}.${k}`, "utf-8").trim();
  return { ws, cfg, commit, read, git };
}

test("releaseTree: the release runs in a clean worktree at the champion commit with pub/ and the evidence copied in; then it is removed", async () => {
  const w = await workspace({ enabled: true, copy: ["pub", "bench/ev_gates_lc.json"] });
  const r = await release(w.cfg, "dev");
  assert.equal(r.ok, true, r.text);
  assert.equal(w.read("status"), "", "no modified or staged tracked files: the push tool's check passes");
  assert.equal(w.read("head"), w.commit, "HEAD is the champion's commit, not the shared tree's newer one");
  assert.match(w.read("cwd"), /\/\.loom-distro\/release\/t9-[0-9a-z]+\/inkling2$/, "same basename as the workspace (the push message names it)");
  assert.equal(w.read("pub"), '{"repo": "loom-fun/x"}\nprog\n{}');
  assert.equal((await w.git("worktree", "list")).stdout.trim().split("\n").length, 1, "the release worktree is removed");
  assert.ok(!fs.existsSync(path.join(w.cfg.stateDir, "release")) || fs.readdirSync(path.join(w.cfg.stateDir, "release")).length === 0);
  assert.equal(fs.readFileSync(path.join(w.ws, "AGENTS.md"), "utf-8"), "rules, edited by another agent\n", "the shared tree is untouched");
  assert.match((await w.git("status", "--porcelain")).stdout, /^A  GATES_CHANGELOG\.md$/m);
});

test("releaseTree off: the command sees the shared tree with the other agents' edits (what the push tool refuses); missing inputs are named", async () => {
  const off = await workspace();
  assert.equal((await release(off.cfg, "dev")).ok, true);
  assert.match(off.read("status"), /M AGENTS\.md/);
  const w = await workspace({ enabled: true, copy: ["pub", "bench/missing.json"] });
  const r = await release(w.cfg, "dev");
  assert.equal(r.ok, false);
  assert.match(r.text, /release inputs missing in the workspace: bench\/missing\.json/);
  assert.equal((await w.git("worktree", "list")).stdout.trim().split("\n").length, 1);
});

test("release: refuses when the finish ran on another build of the champion; records the published commit", async () => {
  const w = await workspace({ enabled: true, copy: ["pub"] });
  updateState(w.cfg.stateDir, (s) => {
    s.champion = { ...s.champion!, pkg: path.join(w.cfg.stateDir, "pkgs", "a04c325ddd") };
  });
  new Ledger(w.cfg.ledgerPath).append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t9", pkg: "360c47c757" });
  const r = await release(w.cfg, "dev");
  assert.equal(r.ok, false);
  assert.match(r.text, /finish ran on package 360c47c757, not on a04c325ddd/);
  new Ledger(w.cfg.ledgerPath).append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t9", pkg: "a04c325ddd" });
  const cfg = { ...w.cfg, commands: { ...w.cfg.commands, release: { dev: `echo checks passed; echo '{"commit": "c0ffee1234", "branch": "dev"}'` } } };
  assert.equal((await release(cfg, "dev")).ok, true);
  const row = new Ledger(w.cfg.ledgerPath).query({ kind: "task" }).filter((x) => x.label === "release-dev").at(-1)!;
  assert.deepEqual([row.verdict, row.sha, row.pkg], ["PASS", "c0ffee1234", "a04c325ddd"]);
});

test("a tracked release input that differs from the champion's commit (CREDITS.md) is committed in the release tree, so the push sees a clean tree", async () => {
  const w = await workspace({ enabled: true, copy: ["pub", "bench/ev_gates_lc.json", "AGENTS.md"] });
  const r = await release(w.cfg, "dev");
  assert.equal(r.ok, true, r.text);
  assert.equal(w.read("status"), "", "clean: the push tool's check passes");
  const ref = (await w.git("rev-parse", "refs/loom-distro/release/t9")).stdout.trim();
  assert.equal(w.read("head"), ref, "the pushed commit is kept under refs/loom-distro/release/t9");
  assert.equal((await w.git("rev-parse", `${ref}^`)).stdout.trim(), w.commit, "on top of the champion's commit");
  assert.equal((await w.git("show", `${ref}:AGENTS.md`)).stdout, "rules, edited by another agent\n");
  assert.equal(fs.readFileSync(path.join(w.ws, "AGENTS.md"), "utf-8"), "rules, edited by another agent\n", "the shared tree is untouched");
});

test("--label/--pkg: an earlier finished champion is released from its own commit, only with the programs its finish recorded, in the package and in the card", async () => {
  const w = await workspace({ enabled: true, copy: ["pub", "bench/ev_gates_lc.json"] });
  // t37 was kept (its "champion t37:" commit), finished (DONE + card_inputs.json), then t42 was kept and is unfinished.
  fs.writeFileSync(path.join(w.ws, "kernel.py"), "v = 37\n");
  await w.git("add", "kernel.py");
  await w.git("commit", "-qm", "champion t37: faster prefill");
  const c37 = (await w.git("rev-parse", "HEAD")).stdout.trim();
  await w.git("commit", "-q", "--allow-empty", "-m", "champion t42: newer");
  const pkg = path.join(w.cfg.stateDir, "pkgs", "d0efb13d76");
  fs.mkdirSync(pkg, { recursive: true });
  const fd = path.join(w.ws, w.cfg.finish.dir, "t37-abc");
  fs.mkdirSync(fd, { recursive: true });
  fs.writeFileSync(path.join(fd, "DONE"), JSON.stringify({ verdict: "PASS", pkg: "d0efb13d76" }));
  fs.writeFileSync(path.join(fd, "card_inputs.json"), JSON.stringify({ programs_sha256: "P37" }));
  const ledger = new Ledger(w.cfg.ledgerPath);
  ledger.append({ kind: "task", label: "finish", verdict: "PASS", evidence: "t37", pkg: "d0efb13d76" } as any);
  ledger.append({ kind: "task", label: "finish", verdict: "FAIL at gates-full", evidence: "t42", pkg: "1111111111" } as any);
  const programsOf = (card: string) => (d: string) => (d === pkg ? "P37" : d.endsWith("/pub") ? card : undefined);
  const ok = await release(w.cfg, "dev", { label: "t37", pkg: "d0efb13d76", programsOf: programsOf("P37") });
  assert.equal(ok.ok, true, ok.text);
  assert.equal(w.read("head"), c37, "the tree is at t37's commit, not the current champion's");
  assert.equal(ledger.query({ kind: "task" }).filter((r) => r.label === "release-dev").at(-1)?.evidence, "t37");
  // A later finish rewrote pub/ (t42's card): refused, nothing pushed.
  const bad = await release(w.cfg, "dev", { label: "t37", pkg: "d0efb13d76", programsOf: programsOf("P42") });
  assert.equal(bad.ok, false);
  assert.match(bad.text, /the card in pub\/ \(programs P42\) is not t37's finish's \(P37\)/);
  // The package's programs differ from the finish's record: refused before anything runs.
  const drift = await release(w.cfg, "dev", { label: "t37", pkg: "d0efb13d76", programsOf: () => "OTHER" });
  assert.match(drift.text, /t37's package d0efb13d76 programs OTHER differ from its finish's record P37/);
  assert.match((await release(w.cfg, "dev", { label: "t99", pkg: "d0efb13d76", programsOf: programsOf("P37") })).text, /has not passed loom_finish|no "champion t99:" commit/);
});

test("loom-pi release dev --label L --pkg P reaches release() with the values (not their arrays)", async () => {
  const { spawnSync } = await import("node:child_process");
  const w = await workspace({ enabled: true, copy: ["pub"] });
  fs.writeFileSync(path.join(w.ws, "loom-distro.json"), JSON.stringify({ commands: { release: { dev: "true" } }, releaseTree: { enabled: true, copy: ["pub"] } }));
  const launch = new URL("../scripts/launch.mjs", import.meta.url).pathname;
  const r = spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", launch, "release", "dev", "--label", "t37", "--pkg", "d0efb13d76"], { cwd: w.ws, encoding: "utf-8" });
  assert.match(r.stdout + r.stderr, /package d0efb13d76 of t37 is not in .*pkgs/);
});

test("a release whose card holds the gates' scratch files (model_depthN.json, model_target.json) is refused; off by switch", async () => {
  const w = await workspace({ enabled: true, copy: ["pub", "bench/ev_gates_lc.json"] });
  fs.writeFileSync(path.join(w.ws, "pub", "model_depth1.json"), "{}");
  fs.writeFileSync(path.join(w.ws, "pub", "model_target.json"), "{}");
  const r = await release(w.cfg, "dev");
  assert.equal(r.ok, false);
  assert.match(r.text, /pub\/ holds the gates' scratch files model_depth1\.json, model_target\.json .*--skip-gate-files/);
  const row = new Ledger(w.cfg.ledgerPath).query({ kind: "task" }).filter((x) => x.label === "release-dev").at(-1);
  assert.equal(row?.verdict, "FAIL (refused)", "a result the tick reports, not 'ended without a result'");
  assert.equal((await w.git("worktree", "list")).stdout.trim().split("\n").length, 1, "the release tree is removed");
  const off = await release({ ...w.cfg, releaseTree: { ...w.cfg.releaseTree, refuseGateFiles: false } }, "dev");
  assert.equal(off.ok, true, off.text);
});
