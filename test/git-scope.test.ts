// Git operations must touch only the code being optimized, never the workspace's build artifacts.
// A real workspace (work/inkling2) holds 17 GB of untracked GGUFs, packages and logs next to kit/.
// Unscoped, `git add -A` would store them and `git clean` would delete them.
//
//   node --test test/git-scope.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { tmp } from "./helpers.ts";

async function workspace() {
  const ws = tmp("scope-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  fs.mkdirSync(path.join(ws, "kit"));
  fs.writeFileSync(path.join(ws, "kit", "gen.py"), "v = 1\n");
  fs.mkdirSync(path.join(ws, "pkg_old"));
  fs.writeFileSync(path.join(ws, "pkg_old", "model.json"), "{}");
  fs.mkdirSync(path.join(ws, "gguf"));
  const big = path.join(ws, "gguf", "model.gguf");
  fs.writeFileSync(big, "");
  fs.truncateSync(big, 64 * 2 ** 20); // sparse: 64 MiB on paper, nothing on disk
  fs.mkdirSync(path.join(ws, "bench"));
  fs.writeFileSync(path.join(ws, "bench", "gates.log"), "PASS\n");
  return ws;
}

const tracked = async (ws: string, rev: string) => (await defaultRunner("git", ["ls-tree", "-r", "--name-only", rev], { cwd: ws })).stdout.trim().split("\n").filter(Boolean);

test("scoped to kit/: commits and snapshots contain only kit/, and the hash ignores everything else", async () => {
  const ws = await workspace();
  const git = new Git(defaultRunner, ws, ["kit"]);
  await git.commitAll("champion");
  assert.deepEqual(await tracked(ws, "HEAD"), ["kit/gen.py"]);
  const h1 = await git.sourceHash("");
  fs.writeFileSync(path.join(ws, "bench", "gates.log"), "FAIL\n");
  assert.equal(await git.sourceHash(""), h1, "artifacts outside the scope do not change the hash");
  fs.writeFileSync(path.join(ws, "kit", "gen.py"), "v = 2\n");
  assert.notEqual(await git.sourceHash(""), h1);
  const snap = await git.snapshot("refs/loom-distro/trials/t1", "t1");
  assert.deepEqual(await tracked(ws, snap), ["kit/gen.py"]);
  assert.deepEqual(await git.changedFiles(), ["kit/gen.py"]);
});

test("restore puts kit/ back and never deletes artifacts outside it", async () => {
  const ws = await workspace();
  const git = new Git(defaultRunner, ws, ["kit"]);
  const rev = await git.commitAll("champion");
  fs.writeFileSync(path.join(ws, "kit", "gen.py"), "v = 99\n");
  fs.writeFileSync(path.join(ws, "kit", "scratch.py"), "x = 1\n");
  await git.restore(rev);
  assert.equal(fs.readFileSync(path.join(ws, "kit", "gen.py"), "utf-8"), "v = 1\n");
  assert.equal(fs.existsSync(path.join(ws, "kit", "scratch.py")), false, "new files inside the scope are removed (they were snapshotted first by revert)");
  for (const f of ["pkg_old/model.json", "gguf/model.gguf", "bench/gates.log"]) assert.ok(fs.existsSync(path.join(ws, f)), `${f} must survive`);
});

test("an unscoped workspace with large files refuses to snapshot and says how to fix it", async () => {
  const ws = await workspace();
  const git = new Git(defaultRunner, ws);
  await assert.rejects(git.commitAll("x"), /gguf\/model\.gguf is 64 MiB.*set "source" in loom-distro\.json/s);
  await assert.rejects(git.snapshot("refs/x", "x"), /set "source"/);
  await assert.rejects(git.sourceHash(""), /set "source"/);
  assert.equal(fs.existsSync(path.join(ws, "gguf", "model.gguf")), true);
});

test("too many files in scope is refused too, before anything is read", async () => {
  const ws = await workspace();
  fs.rmSync(path.join(ws, "gguf"), { recursive: true });
  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(ws, "kit", `f${i}.py`), "x");
  const git = new Git(defaultRunner, ws, ["."], { maxFiles: 20 });
  await assert.rejects(git.sourceHash(""), /41 files|4\d files/);
});

test("ignored build output and bytecode inside the scope do not change the source hash", async () => {
  const ws = await workspace();
  const git = new Git(defaultRunner, ws, ["kit"]);
  await git.excludePatterns(["__pycache__/", "*.pyc", "kit/out/"]);
  await git.excludePatterns(["__pycache__/"]); // idempotent
  const h = await git.sourceHash("");
  fs.mkdirSync(path.join(ws, "kit", "__pycache__"));
  fs.writeFileSync(path.join(ws, "kit", "__pycache__", "gen.cpython-312.pyc"), "bytecode");
  fs.mkdirSync(path.join(ws, "kit", "out"));
  fs.writeFileSync(path.join(ws, "kit", "out", "model.loom"), "generated");
  assert.equal(await git.sourceHash(""), h);
  const ex = fs.readFileSync(path.join(ws, ".git", "info", "exclude"), "utf-8");
  assert.equal(ex.split("\n").filter((l) => l === "__pycache__/").length, 1);
});
