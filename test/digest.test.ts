// loom-pi digest (lib/digest.ts): one stable line per workspace, the events since the last look, and --changed
// printing only what moved. Files only; no pi, no GPU.
//
//   node --test test/digest.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { formatDigest, workspaceDigest } from "../lib/digest.ts";
import { resolveConfig } from "../lib/config.ts";
import { emitEvent } from "../lib/events.ts";
import { post } from "../lib/inbox.ts";
import { tmp } from "./helpers.ts";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

function ws(name: string) {
  const dir = path.join(tmp("dg-"), name);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "loom-distro.json"), JSON.stringify({ workspace: "." }));
  return resolveConfig({ workspace: "." }, { cwd: dir });
}

test("a workspace's line is stable while nothing changes, and moves when something does", () => {
  const cfg = ws("lane-a");
  const a = workspaceDigest(cfg.workspace, cfg.stateDir, 0, 1_000);
  const b = workspaceDigest(cfg.workspace, cfg.stateDir, 0, 9_000_000);
  assert.equal(a.line, b.line, "no clock readings in the line");
  assert.match(a.line, /^lane-a: session down; champion none; item none; trials - running, 0 queued; jobs -$/);
  post(cfg.stateDir, "a note", { when: "wake" });
  assert.match(workspaceDigest(cfg.workspace, cfg.stateDir, 0).line, /inbox 1 waiting$/);
});

test("--changed prints moved workspaces and new events only, then no changes", () => {
  const a = ws("lane-a");
  const b = ws("lane-b");
  const look = (memo: any) => formatDigest([a, b].map((c) => workspaceDigest(c.workspace, c.stateDir, memo[c.workspace]?.eventIndex)), memo, true);
  const first = look({});
  assert.match(first.text, /^lane-a: [\s\S]*lane-b: [\s\S]*\(0 workspaces unchanged\)$/);
  assert.equal(look(first.memo).text, "no changes in 2 workspaces");
  emitEvent(b, "kept", "t12 kept: dec_tps +3.1%");
  const third = look(first.memo);
  assert.match(third.text, /^lane-b: .*\n  \d\d:\d\d kept: t12 kept: dec_tps \+3\.1%\n\(1 workspace unchanged\)$/);
  assert.equal(look(third.memo).text, "no changes in 2 workspaces", "an event is reported once");
});

test("loom-pi digest --changed from the command line keeps its memo in the given file", () => {
  const a = ws("lane-a");
  const memo = path.join(tmp("dgm-"), "digest.json");
  const run = () => spawnSync("node", ["--disable-warning=ExperimentalWarning", `${ROOT}/scripts/launch.mjs`, "digest", "--changed", "--memo", memo, a.workspace], { encoding: "utf-8", env: { ...process.env } });
  const r1 = run();
  assert.equal(r1.status, 0, r1.stderr);
  assert.match(r1.stdout, /^lane-a: session down/);
  assert.equal(run().stdout.trim(), "no changes in 1 workspace");
});
