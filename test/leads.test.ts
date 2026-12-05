// Leads: ideas from others' work, credited. The store, delivery with trial results, and credit following the result.
//
//   node --test test/leads.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { type Lead, addLeads, checkLead, creditsMarkdown, deliverLeads, formatLead, leadStates, linkTrials, nextLeads, recordLead, rejectLead } from "../lib/leads.ts";
import { Ledger } from "../lib/ledger.ts";
import { loomFinish } from "../lib/status.ts";
import { loomTry } from "../lib/trial.ts";
import { tmp } from "./helpers.ts";

const card = (id: string, over: Partial<Lead> = {}): Lead => ({
  id,
  title: `idea ${id}`,
  idea: "Read each weight once for all rows and share the decoded values across the row accumulators.",
  credits: [{ url: `https://github.com/o/r/pull/${id.length}`, author: "someone", license: "MIT", ref: `r#${id.length}` }],
  ...over,
});

test("a card with code in it is refused: leads carry ideas in prose", () => {
  assert.match(checkLead(card("a", { idea: "Do this:\n```\nfor (int i = 0; i < n; i++) acc += w[i];\n```" }))!, /code block/);
  assert.match(checkLead(card("b", { idea: "acc[r] = fmaf(s, d, acc[r]);\nx = y;\nz = w;" }))!, /looks like code/);
  assert.match(checkLead(card("c", { credits: [] }))!, /credit/);
  assert.equal(checkLead(card("d")), undefined);
});

test("cards are added once; refused cards are reported, not stored", () => {
  const dir = tmp();
  const r = addLeads(dir, [card("a"), card("a"), card("b", { idea: "x;\ny;\nz;" })]);
  assert.deepEqual(r.added, ["a"]);
  assert.equal(r.refused.length, 1);
  assert.equal(addLeads(dir, [card("a")]).added.length, 0, "a known id is not added again");
  assert.equal(leadStates(dir).size, 1);
});

test("leads for the current hot spots come first; one for a kernel not in the profile waits", () => {
  const dir = tmp();
  addLeads(dir, [card("cold", { hotspot: "attention" }), card("hot", { hotspot: "moe_gu" }), card("plain")]);
  const top = [{ name: "g_ink_moe_gu_nvfp4", sharePct: 30 }, { name: "g_head_mv", sharePct: 5 }];
  assert.deepEqual(nextLeads(dir, 3, top).map((l) => l.id), ["hot", "plain", "cold"]);
});

test("the short form cuts at a sentence or a word, never mid-word", () => {
  const long = "Keep one accumulator per verify row and convert each chunk of weight codes once and share it across the rows and apply the block scale as two fused multiply-adds per block instead of a separate dequant step always";
  const s = card("x", { idea: long });
  const short = formatLead(s);
  assert.match(short, /\w\.\.\. \(credit/);
  assert.ok(long.startsWith(short.split(": ")[1].replace(/\.\.\. \(credit.*$/, "")));
  assert.match(formatLead(card("y", { idea: "First sentence here. Second one is not shown." })), /: First sentence here\. \(credit: someone\)$/);
});

test("a delivered lead is not offered again, and an answer is not undone by a later delivery", () => {
  const dir = tmp();
  addLeads(dir, [card("a"), card("b"), card("c")]);
  const first = deliverLeads(dir, 2);
  assert.match(first, /\[a\]/);
  assert.match(first, /not their code/);
  assert.match(first, /credit: someone/);
  assert.ok(first.length < 600, `short enough to ride on every result (${first.length} chars)`);
  const second = deliverLeads(dir, 2);
  assert.match(second, /\[c\]/);
  assert.doesNotMatch(second, /\[a\]/);
  assert.equal(deliverLeads(dir, 2), "", "nothing left to offer");
  recordLead(dir, "a", "skip", { reason: "needs MFMA" });
  recordLead(dir, "a", "delivered");
  assert.equal(leadStates(dir).get("a")!.status, "skipped");
});

const quiet: Probe = { procs: async () => [], busy: () => [2], tempC: () => 50, exists: () => false, memAvailableBytes: () => 90 * 2 ** 30 };

async function workspace() {
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const cfg = resolveConfig(
    {
      workspace: ws,
      noiseFloorPct: 1,
      // These tests are about pushed delivery and credit; pull delivery and the own-ideas gate: creativity.test.ts.
      leads: { delivery: "push", ownIdeasFirst: 0, maxLeadStreak: 0 },
      commands: { build: 'mkdir -p {pkg} && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json', perf: "cat {pkg}/m.json", finish: { report: "true" } },
    },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  const ledger = new Ledger(cfg.ledgerPath);
  const deps = { cfg, run: defaultRunner, ledger, git, probe: quiet, sleep: async () => {} };
  return { ws, cfg, git, ledger, deps };
}

test("a kept trial that tried a lead credits it in the ledger, the champion commit and CREDITS.md, and the next leads ride on the result", async () => {
  const s = await workspace();
  addLeads(s.cfg.stateDir, [card("once", { title: "decode once for all rows" }), card("pad"), card("lut")]);
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  fs.writeFileSync(path.join(s.ws, "kernel.py"), "v = 1\n");
  const r = await loomTry(s.deps, { lever: "decode once", lead: "once", env: { TPS: "55" } });
  assert.equal(r.status, "kept");
  assert.match(r.summary, /^leads \(ideas from others' work/m, "the next leads are offered with the result");

  const row = s.ledger.query({ kind: "variant" }).at(-1)!;
  assert.equal(row.lead, "once");
  assert.equal(row.credits?.[0].author, "someone");
  assert.equal(leadStates(s.cfg.stateDir).get("once")!.status, "kept");
  const log = await defaultRunner("git", ["log", "-1", "--format=%B"], { cwd: s.ws });
  assert.match(log.stdout, /Technique from someone \(r#4\), https:\/\/github.com\/o\/r\/pull\/4 \(lead once\)/);

  const f = await loomFinish(s.cfg, defaultRunner, s.ledger);
  assert.match(f.summary, /CREDITS\.md written/);
  const credits = fs.readFileSync(path.join(s.ws, "CREDITS.md"), "utf-8");
  assert.match(credits, /## In the result\n\n- decode once for all rows \(t2\): someone, \[r#4\]/);
  assert.equal(credits, creditsMarkdown(s.cfg.stateDir));

  // A CREDITS.md curated by hand (and committed) is never overwritten: the roll-up goes beside the harness state.
  const curated = "# Credits\n\nHand-curated: 11 rows, gaps, unresolved.\n";
  fs.writeFileSync(path.join(s.ws, "CREDITS.md"), curated);
  const again = await loomFinish(s.cfg, defaultRunner, s.ledger);
  assert.equal(fs.readFileSync(path.join(s.ws, "CREDITS.md"), "utf-8"), curated);
  assert.match(again.summary, /CREDITS\.md exists and was left as it is; the harness's roll-up is in .*credits-rollup\.md to merge/);
  assert.equal(fs.readFileSync(path.join(s.cfg.stateDir, "credits-rollup.md"), "utf-8"), creditsMarkdown(s.cfg.stateDir));
});

test("a rejected trial records the lead as tried, with the cause", async () => {
  const s = await workspace();
  addLeads(s.cfg.stateDir, [card("pad")]);
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  fs.writeFileSync(path.join(s.ws, "kernel.py"), "v = 2\n");
  const r = await loomTry(s.deps, { lever: "pad strides", lead: "pad", env: { TPS: "45" } });
  assert.equal(r.status, "rejected");
  const st = leadStates(s.cfg.stateDir).get("pad")!;
  assert.equal(st.status, "tried");
  assert.deepEqual(st.trials, ["t2"]);
  assert.match(st.reason!, /worse/);
});

test("delivery can be turned off", async () => {
  const s = await workspace();
  s.cfg.leads.perDelivery = 0;
  addLeads(s.cfg.stateDir, [card("a")]);
  const r = await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  assert.doesNotMatch(r.summary, /leads/);
  assert.equal(leadStates(s.cfg.stateDir).get("a")!.status, "new");
});

test("pull delivery (the default): no ideas ride on results; after a keep, the next candidates by expected gain, locked leads hidden", async () => {
  const s = await workspace();
  s.cfg.leads = { ...s.cfg.leads, delivery: "pull", ownIdeasFirst: 2 };
  addLeads(s.cfg.stateDir, [card("once", { title: "decode once" })]);
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  fs.writeFileSync(path.join(s.ws, "kernel.py"), "v = 3\n");
  const r = await loomTry(s.deps, { lever: "own idea", env: { TPS: "55" } });
  assert.equal(r.status, "kept");
  assert.doesNotMatch(r.summary, /decode once|\[once\]/, "the idea itself is not shown before own ideas");
  assert.match(r.summary, /Next by expected gain[\s\S]*lead \(locked\)/);
  assert.equal(leadStates(s.cfg.stateDir).get("once")!.status, "new");
});

test("a third lead trial in a row is refused, and an idea id must be one of the agent's ideas", async () => {
  const s = await workspace();
  s.cfg.leads = { ...s.cfg.leads, maxLeadStreak: 2 };
  addLeads(s.cfg.stateDir, [card("a"), card("b"), card("c")]);
  await loomTry(s.deps, { lever: "baseline", env: { TPS: "50" } });
  for (const [i, id] of ["a", "b"].entries()) {
    fs.writeFileSync(path.join(s.ws, "kernel.py"), `v = ${10 + i}\n`);
    await loomTry(s.deps, { lever: `lead ${id}`, lead: id, env: { TPS: "45" } });
  }
  fs.writeFileSync(path.join(s.ws, "kernel.py"), "v = 20\n");
  const r = await loomTry(s.deps, { lever: "lead c", lead: "c", env: { TPS: "45" } });
  assert.equal(r.status, "refused");
  assert.match(r.summary, /your last 2 trials were leads: try an idea of your own next/);
  const bad = await loomTry(s.deps, { lever: "mine", idea: "n99", env: { TPS: "45" } });
  assert.match(bad.summary, /n99 is not one of your recorded ideas/);
});

test("a card can be updated in place (an expected gain learned later); its history stays", () => {
  const dir = tmp();
  addLeads(dir, [card("c")]);
  recordLead(dir, "c", "delivered");
  assert.equal(addLeads(dir, [card("c", { expectedGain: { metric: "dec_tps", pct: 15 } })]).added.length, 0, "without update a known id is skipped");
  addLeads(dir, [card("c", { expectedGain: { metric: "dec_tps", pct: 15 } })], undefined, true);
  const s = leadStates(dir).get("c")!;
  assert.deepEqual(s.lead.expectedGain, { metric: "dec_tps", pct: 15 });
  assert.equal(s.status, "delivered");
});

test("trials can be linked to a lead afterwards: it counts as tried, with the trials", () => {
    const dir = tmp();
  addLeads(dir, [card("wait", { priority: 1 })]);
  assert.match(linkTrials(dir, "wait", [{ label: "t4", kept: false, verdict: "noise" }, { label: "t7", kept: false }]), /wait: linked t4 \(tried\), t7 \(tried\)/);
  const s = leadStates(dir).get("wait")!;
  assert.equal(s.status, "tried");
  assert.deepEqual(s.trials, ["t4", "t7"]);
  assert.throws(() => linkTrials(dir, "nope", [{ label: "t1", kept: false }]), /no lead nope/);
});

test("a rejected lead is never ranked or offered again, and keeps its reason", () => {
  const sd = tmp("state-");
  addLeads(sd, [{ id: "lossy-1", title: "int4 GPTQ", idea: "requantize", credits: [{ url: "https://x" }], expectedGain: { metric: "dec_tps", pct: 69 } }]);
  assert.match(rejectLead(sd, "lossy-1", "LOSSY: requantizes weights"), /rejected/);
  const s = leadStates(sd).get("lossy-1")!;
  assert.equal(s.status, "rejected");
  assert.equal(s.reason, "LOSSY: requantizes weights");
  assert.deepEqual(nextLeads(sd, 5).map((l) => l.id), []);
  assert.throws(() => rejectLead(sd, "nope", "x"), /no lead nope/);
});
