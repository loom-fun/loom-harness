// Exploit, then diversify, then escalate: notes on trial results after a run with no keep (lib/diversify.ts).
//
//   node --test test/diversify.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { diversifyNote, noKeepRun } from "../lib/diversify.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import { Ledger, type LedgerEntry } from "../lib/ledger.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const ledgerWith = (rows: Array<Partial<LedgerEntry>>) => {
  const l = new Ledger(path.join(tmp(), "l.jsonl"));
  for (const r of rows) l.append({ kind: "variant", label: "t", ...r });
  return l;
};

const cfgWith = (rules: Record<string, number>) =>
  resolveConfig({ workspace: tmp(), profile: { families: [["attention (flash)", "attn|flash"], ["MoE experts", "^g_moe_"]] }, rules }, { cwd: tmp() });

test("the run counts concluded trials since the last keep and skips the ones that say nothing about the approach", () => {
  const l = ledgerWith([{ verdict: "noise" }, { verdict: "better" }, { verdict: "worse" }, { verdict: "could not measure: box" }, { verdict: "stack: parked" }, { verdict: "rejected: gate: FAIL" }]);
  assert.equal(noKeepRun(l).count, 2);
  assert.equal(noKeepRun(ledgerWith([{ verdict: "worse" }, { verdict: "baseline (first)" }])).count, 0);
  assert.equal(noKeepRun(ledgerWith([])).count, 0);
});

test("off by default; at each multiple of rules.diversify the note names the dominant family and the principles tried", () => {
  const rows = [
    { verdict: "worse", kernels: ["g_attn_split"], principle: "tiling" },
    { verdict: "noise", kernels: ["g_flash2"], principle: "fusion" },
    { verdict: "noise", kernels: ["g_moe_gu"], principle: "tiling" },
  ];
  assert.equal(diversifyNote(cfgWith({}), ledgerWith(rows)), undefined, "off by default");
  const cfg = cfgWith({ diversify: 3 });
  assert.equal(diversifyNote(cfg, ledgerWith(rows.slice(0, 2))), undefined, "two is not yet a run");
  const note = diversifyNote(cfg, ledgerWith(rows))!;
  assert.match(note, /^No keep in the last 3 trials \(2 of them on attention \(flash\)\); principles tried: tiling, fusion\. Diversify:/);
  assert.equal(diversifyNote(cfg, ledgerWith([...rows, { verdict: "noise" }])), undefined, "only at multiples, not on every result");
});

test("from rules.escalate on, the note asks for a companion from another model family", () => {
  const cfg = cfgWith({ diversify: 2, escalate: 4 });
  const l = ledgerWith([{ verdict: "noise" }, { verdict: "noise" }]);
  assert.match(diversifyNote(cfg, l)!, /Diversify:/);
  l.append({ kind: "variant", label: "t", verdict: "worse" });
  l.append({ kind: "variant", label: "t", verdict: "worse" });
  assert.match(diversifyNote(cfg, l)!, /^No keep in the last 4 trials\. Escalate: .*companion from a different model family/);
  l.append({ kind: "variant", label: "t", verdict: "better" });
  assert.equal(diversifyNote(cfg, l), undefined, "a keep resets the run");
});

test("end to end: loom_try appends the note to the result that completes the run, and never refuses", async () => {
  const ws = tmp("diversify-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "k.py"), "v = 0\n");
  const cfg = resolveConfig(
    { workspace: ws, rules: { diversify: 2, streak: 99 }, commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": 50}" > {pkg}/m.json && cp {src}/k.py {pkg}/', perf: "cat {pkg}/m.json" } },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const probe = { procs: async () => [], busy: () => [1], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  const deps = { cfg, run: defaultRunner, ledger: new Ledger(cfg.ledgerPath), git, probe, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline" });
  const results = [];
  for (let i = 1; i <= 3; i++) {
    fs.writeFileSync(path.join(ws, "k.py"), `v = ${i}\n`);
    results.push(await loomTry(deps, { lever: `tweak ${i}` }));
  }
  assert.deepEqual(results.map((r) => r.status), ["rejected", "rejected", "rejected"]);
  assert.doesNotMatch(results[0].summary, /No keep in the last/);
  assert.match(results[1].summary, /No keep in the last 2 trials\. Diversify:/);
});
