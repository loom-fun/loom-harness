// Same-failure streaks: the cause key, the streak, the note, and the refusal until the agent reflects.
//
//   node --test test/streak.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { recordNote } from "../lib/compaction.ts";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger } from "../lib/ledger.ts";
import { causeKey, currentStreak, streakBlock, streakNote } from "../lib/streak.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

test("cause keys group the same failure and ignore numbers and hashes", () => {
  assert.equal(causeKey("rejected: kernels: g_attn: VGPR 243 > budget 216"), causeKey("rejected: kernels: g_attn: VGPR 251 > budget 216"));
  assert.notEqual(causeKey("rejected: kernels: VGPR 243 > budget 216"), causeKey("rejected: gate: compare FAIL 2 prompts"));
  assert.equal(causeKey("noise"), "noise");
  assert.equal(causeKey("inconclusive"), "inconclusive");
  assert.equal(causeKey("better"), undefined);
  assert.equal(causeKey("baseline (first measurement becomes the champion)"), undefined);
});

const ledgerWith = (verdicts: string[]) => {
  const l = new Ledger(path.join(tmp(), "l.jsonl"));
  for (const v of verdicts) l.append({ kind: "variant", label: "t", verdict: v });
  return l;
};

test("the streak counts identical outcomes at the end and stops at a different one or a success", () => {
  assert.deepEqual(currentStreak(ledgerWith(["noise", "noise", "noise"])).count, 3);
  assert.deepEqual(currentStreak(ledgerWith(["noise", "worse", "noise", "noise"])).count, 2);
  assert.deepEqual(currentStreak(ledgerWith(["noise", "noise", "better"])).count, 0);
  assert.deepEqual(currentStreak(ledgerWith([])).count, 0);
});

test("at the limit the result gets a note and the next trial is refused until the agent reflects", async () => {
  const l = ledgerWith(["rejected: kernels: VGPR 243 > 216", "rejected: kernels: VGPR 250 > 216"]);
  assert.equal(streakBlock(l, 3), undefined, "two is not yet a streak");
  l.append({ kind: "variant", label: "t", verdict: "rejected: kernels: VGPR 239 > 216" });
  assert.match(streakNote(currentStreak(l), 3)!, /3rd result in a row with the same outcome \(kernels: vgpr #/);
  assert.match(streakBlock(l, 3)!, /last 3 trials ended the same way/);
  // the harness's own bookkeeping does not count as reflection
  l.append({ kind: "lever", source: "harness", lever: "x", outcome: "rejected", reason: "auto" });
  assert.ok(streakBlock(l, 3));
  await new Promise((r) => setTimeout(r, 5));
  recordNote(l, { kind: "lever", lever: "far-merge", outcome: "rejected", text: "every variant spills past 216 VGPRs; needs a split kernel" });
  assert.equal(streakBlock(l, 3), undefined);
});

test("asking a companion also counts as reflection", async () => {
  const l = ledgerWith(["noise", "noise", "noise"]);
  await new Promise((r) => setTimeout(r, 5));
  l.append({ kind: "consult", label: "designer:opus", text: "why is everything noise?" });
  assert.equal(streakBlock(l, 3), undefined);
});

test("end to end: three noise results, then loom_try refuses the fourth until a note, then runs it", async () => {
  const ws = tmp("streak-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "k.py"), "v = 0\n");
  const cfg = resolveConfig({ workspace: ws, commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json && cp {src}/k.py {pkg}/', perf: "cat {pkg}/m.json" } }, { cwd: ws });
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  const ledger = new Ledger(cfg.ledgerPath);
  const deps = { cfg, run: defaultRunner, ledger, git, probe, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline" });
  const results = [];
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(ws, "k.py"), `v = ${i}\n`);
    results.push(await loomTry(deps, { lever: `tweak ${i}` }));
  }
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected", "rejected"]);
  assert.match(results[2].summary, /3rd result in a row with the same outcome \(noise\)/);
  fs.writeFileSync(path.join(ws, "k.py"), "v = 4\n");
  const fourth = await loomTry(deps, { lever: "tweak 4" });
  assert.equal(fourth.status, "refused");
  assert.match(fourth.summary, /last 3 trials ended the same way \(noise\)/);
  await new Promise((r) => setTimeout(r, 5));
  recordNote(ledger, { kind: "finding", text: "decode is bandwidth-bound here; scheduling tweaks cannot move it" });
  assert.equal((await loomTry(deps, { lever: "different approach" })).status, "rejected", "it runs again (and is noise again here)");
});
