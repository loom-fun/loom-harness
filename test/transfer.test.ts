// Sibling transfers report how much of the sibling's measured gain they reproduced (lib/transfer.ts).
//
//   node --test test/transfer.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import type { PairedComparison } from "../lib/stats.ts";
import { claimedGains, measuredGains, reproductionNote, transferSource } from "../lib/transfer.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const cmp = (deltaPct: number) => ({ deltaPct }) as PairedComparison;

test("the lever names the source; gains come from the paired rounds in the better direction", () => {
  assert.deepEqual(transferSource("auto: sibling transfer from qwen35/t91 (MOE_TILE=64)"), { ws: "qwen35", trial: "t91" });
  assert.deepEqual(transferSource("GDN fold, transfer from qwen3.6-a/t7"), { ws: "qwen3.6-a", trial: "t7" });
  assert.equal(transferSource("tile 64"), undefined);
  const g = measuredGains([
    { c: { dec_tps: 100, ttft_ms: 200 }, t: { dec_tps: 110, ttft_ms: 180 } },
    { c: { dec_tps: 100, ttft_ms: 200 }, t: { dec_tps: 110, ttft_ms: 180 } },
  ]);
  assert.ok(Math.abs(g.dec_tps - 10) < 1e-9);
  assert.ok(Math.abs(g.ttft_ms - (200 / 180 - 1) * 100) < 1e-9, "lower is better for latency");
});

test("the note gives the share reproduced per metric and flags a share under the minimum", () => {
  const src = { ws: "qwen35", trial: "t91" };
  assert.equal(reproductionNote(src, { dec_tps: 10 }, { dec_tps: cmp(9.5) }, 90), "Transfer from qwen35/t91 reproduced dec_tps 95% (here +9.5%, there +10.0%).");
  assert.match(reproductionNote(src, { dec_tps: 10 }, { dec_tps: cmp(4) }, 90)!, /dec_tps 40% \(here \+4\.0%, there \+10\.0%\)\. Below 90%: the gain did not fully carry over/);
  assert.match(reproductionNote(src, { ttft_ms: 10 }, { ttft_ms: cmp(-10) }, 90)!, /ttft_ms 100%/);
  assert.equal(reproductionNote(src, { pf_tps: -2 }, { dec_tps: cmp(3), pf_tps: cmp(1) }, 90), undefined, "only metrics the source gained on");
});

async function gitWs(ws: string, tps: number) {
  fs.mkdirSync(ws, { recursive: true });
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "m.json"), JSON.stringify({ dec_tps: tps }));
}

test("end to end: a transferred trial's result reports the share it reproduced; off by default", async () => {
  const root = tmp("transfer-");
  const sib = path.join(root, "qwen35");
  fs.mkdirSync(path.join(sib, ".loom-distro"), { recursive: true });
  new Ledger(path.join(sib, ".loom-distro", "experiments.jsonl")).append({
    kind: "variant",
    label: "t91",
    verdict: "better",
    rounds: [1, 2, 3].map(() => ({ c: { dec_tps: 100 }, t: { dec_tps: 110 } })),
  });
  assert.deepEqual(Object.keys(claimedGains(resolveConfig({ workspace: root, siblings: [sib] }, { cwd: root }), { ws: "qwen35", trial: "t91" }) ?? {}), ["dec_tps"]);
  assert.equal(claimedGains(resolveConfig({ workspace: root, siblings: [sib] }, { cwd: root }), { ws: "qwen35", trial: "t1" }), undefined);

  const run = async (transferCheck: Record<string, unknown> | undefined) => {
    const ws = tmp("transfer-ws-");
    await gitWs(ws, 50);
    const cfg = resolveConfig(
      { workspace: ws, siblings: [sib], ...(transferCheck ? { transferCheck } : {}), commands: { build: "mkdir -p {pkg} && cp {src}/m.json {pkg}/", perf: "cat {pkg}/m.json" } },
      { cwd: ws },
    );
    const git = new Git(defaultRunner, ws);
    await git.commitAll("init");
    await git.excludeLocally(".loom-distro");
    const probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
    const deps = { cfg, run: defaultRunner, ledger: new Ledger(cfg.ledgerPath), git, probe, sleep: async () => {} };
    await loomTry(deps, { lever: "baseline" });
    fs.writeFileSync(path.join(ws, "m.json"), JSON.stringify({ dec_tps: 54 }));
    return loomTry(deps, { lever: "auto: sibling transfer from qwen35/t91 (MOE_TILE=64)" });
  };
  const on = await run({ enabled: true });
  assert.equal(on.status, "kept");
  assert.match(on.summary, /Transfer from qwen35\/t91 reproduced dec_tps 80% \(here \+8\.0%, there \+10\.0%\)\. Below 90%/);
  const off = await run(undefined);
  assert.doesNotMatch(off.summary, /Transfer from/);
});
