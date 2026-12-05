// The research planner (lib/research.ts): what it is told about the run, how its brief is checked, how the scouts
// execute a brief (reference repositories and files, the brief's questions in the extraction), and each search's
// yield. Fake gh and model; no network.
//
//   node --test test/research.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { addLeads, leadStates, recordLead } from "../lib/leads.ts";
import { Ledger } from "../lib/ledger.ts";
import { parseBrief, researchQuestion, searchYield, storeBrief } from "../lib/research.ts";
import { scout } from "../lib/scout.ts";
import { updateState } from "../lib/state.ts";
import { fakeRunner, sleepNone, tmp } from "./helpers.ts";

function config() {
  const ws = tmp("research-");
  return resolveConfig({ workspace: ws, model: "inkling2", scout: { model: "test/flash", repos: [], deviceFacts: "wave32" }, research: { maxSearches: 2 } }, { cwd: ws });
}

const QUESTION = "How do the fastest engines raise draft acceptance at temperature 1 with a small block drafter?";

test("a brief is checked search by search: a question and terms or files, known levers, well-formed repositories and paths, at most maxSearches", () => {
  const cfg = config();
  const answer = `Here is the brief:\n${JSON.stringify({
    searches: [
      { question: QUESTION, why: "acceptance is the largest lever", lever: "acceptance", terms: ["draft acceptance", "x".repeat(80)], repos: ["ref/engine", "not a repo"], paths: ["ref/engine:docs/drafting.md", "ref/engine:../etc/passwd"] },
      { question: "no terms" },
      { question: "MoE GEMV tails", lever: "warp", terms: ["moe gemv"] },
      { question: "a third that is over the cap", lever: "kernel", terms: ["x"] },
    ],
    avoid: ["int4 requantization"],
  })}`;
  const p = parseBrief(answer, cfg, new Date("2026-11-24T05:06:00Z"));
  assert.deepEqual(p.refused, ["search 2: needs a question and terms or paths"]);
  const b = p.brief!;
  assert.equal(b.id, "b202611240506");
  assert.deepEqual(b.searches.map((s) => [s.id, s.lever]), [["s1", "acceptance"], ["s3", "other"]]);
  assert.deepEqual(b.searches[0].terms, ["draft acceptance"]);
  assert.deepEqual(b.searches[0].repos, ["ref/engine"]);
  assert.deepEqual(b.searches[0].paths, ["ref/engine:docs/drafting.md"]);
  assert.deepEqual(b.avoid, ["int4 requantization"]);
  assert.deepEqual(parseBrief("no json", cfg).refused, ["no JSON with a searches array"]);
});

test("the planner is told what the run learned: trial verdicts, leads with the agent's reasons and outcomes, notes, and each earlier search's yield", () => {
  const cfg = config();
  const ledger = new Ledger(cfg.ledgerPath);
  updateState(cfg.stateDir, (s) => {
    s.baseline = { label: "t1", metrics: { dec_tps: 46 } };
    s.champion = { label: "t1", hash: "h", metrics: { dec_tps: 46, dec_acc: 0.17 }, ts: "x" };
    s.targets = { dec_tps: 55, dec_acc: 0.5 };
  });
  ledger.append({ kind: "variant", label: "t12", verdict: "worse", lead: "r2.1", hypothesis: "coupled proposals lift T=1 acceptance" });
  ledger.append({ kind: "note", noteKind: "finding", text: "the sampler's RNG lives in loom-serve, not the package" } as any);
  storeBrief(cfg, { id: "b1", ts: "2026-11-23T00:00:00Z", searches: [{ id: "s1", question: "coupled draft sampling", why: "", lever: "acceptance", terms: ["coupled proposals"], repos: [], paths: [] }], avoid: ["lossy"] });
  addLeads(cfg.stateDir, [{ id: "r2.1", title: "Coupled proposals", idea: "share the uniform draw", credits: [{ url: "https://x" }], lever: "acceptance", research: "b1/s1" }]);
  recordLead(cfg.stateDir, "r2.1", "tried", { trial: "t12", reason: "worse" });
  recordLead(cfg.stateDir, "r2.1", "outcome", { reason: "did not engage: the RNG is in loom-serve, out of the package's reach" });
  assert.equal(leadStates(cfg.stateDir).get("r2.1")!.status, "tried", "an outcome does not change the status");

  const y = searchYield(cfg);
  assert.deepEqual(y.map((x) => [x.ref, x.added, x.tried, x.kept]), [["b1/s1", 1, 1, 0]]);

  const q = researchQuestion(cfg, ledger);
  assert.match(q, /acceptance dec_acc: up to \+\d+% dec_tps/);
  assert.match(q, /t12: worse \[lead r2\.1\]\n {4}hypothesis: coupled proposals lift T=1 acceptance/);
  assert.match(q, /r2\.1 \[acceptance\] Coupled proposals: tried \(worse\)\n {4}learned: did not engage: the RNG is in loom-serve/);
  assert.match(q, /finding: the sampler's RNG lives in loom-serve/);
  assert.match(q, /coupled draft sampling \(terms coupled proposals\): 1 leads, 1 tried, 0 kept; learned: r2\.1: did not engage/);
  assert.match(q, /Last brief said to avoid: lossy/);
  assert.match(q, /up to 2 searches/);
});

test("the scouts execute a brief: the files and reference repositories it names, its question in the extraction, and leads that remember their search", async () => {
  const cfg = config();
  const DOC = "Adaptive draft length. Sampling the drafter from its own distribution and verifying by rejection keeps acceptance at temperature 1: decode went from 47.0 tok/s to 52.0 tok/s on the same model.";
  const brief = { id: "b2", ts: "2026-11-24T00:00:00Z", avoid: [], searches: [{ id: "s1", question: QUESTION, why: "dec_acc 0.17 against a goal of 0.5; coupled proposals did not engage", lever: "acceptance" as const, terms: ["draft acceptance"], repos: ["ref/engine"], paths: ["ref/engine:docs/drafting.md"] }] };
  const card = { title: "Drafter sampled from its own distribution", kernel: QUESTION, lever: "acceptance", exact: "exact", hardware: "Strix Halo (gfx1151)", idea: "Sample the drafter from its own distribution and verify by rejection sampling.", evidence: "decode went from 47.0 tok/s to 52.0 tok/s on the same model", expectedGain: { metric: "dec_tps", pct: [10, 11] }, quotes: ["decode went from 47.0 tok/s to 52.0 tok/s on the same model"] };
  const f = fakeRunner([
    [/^gh search prs .*--repo ref\/engine/, () => ({ stdout: "[]" })],
    [/^gh api repos\/ref\/engine --jq/, () => ({ stdout: JSON.stringify({ l: "Apache-2.0", o: "ref", p: "2026-11-20T00:00:00Z" }) })],
    [/^gh api repos\/ref\/engine\/contents\/docs\/drafting\.md/, () => ({ stdout: DOC })],
    [/^gh api repos\/ref\/engine\/readme/, () => ({ stdout: "ref engine" })],
    [/^gh api repos\/ref\/engine\/git\/trees/, () => ({ stdout: "" })],
    [/^pi /, (_a, o) => {
      const p = String(o?.input);
      if (p.startsWith("You read other people's")) return { stdout: p.includes("--- source ---\n# ref/engine: docs/drafting.md") ? JSON.stringify([card]) : "[]" };
      if (p.startsWith("Check a summary")) return { stdout: '{"faithful": true, "lossless": true, "fit": "applies", "why": "matches"}' };
      return { code: 1, stderr: `unexpected prompt: ${p.slice(0, 60)}` };
    }],
  ]);
  const r = await scout({ cfg, run: f.run, sleep: sleepNone }, [], { brief });
  assert.deepEqual(r.errors, []);
  assert.equal(r.added.length, 1);
  const lead = leadStates(cfg.stateDir).get(r.added[0])!.lead;
  assert.equal(lead.research, "b2/s1");
  assert.equal(lead.lever, "acceptance");
  assert.deepEqual(lead.expectedGain, { metric: "dec_tps", pct: [10, 11] }, "a measured tok/s gain is kept");
  assert.equal(lead.credits[0].ref, "ref/engine:docs/drafting.md");
  const prompts = f.calls.filter((c) => c.cmd === "pi").map((c) => String(c.opts?.input));
  assert.ok(!prompts.some((p) => p.includes('{"hotspots"')), "with a brief the scouts do not plan their own searches");
  assert.match(prompts.find((p) => p.startsWith("You read other people's"))!, /What we are looking for .*:\n- How do the fastest engines raise draft acceptance .*\(why: dec_acc 0\.17 against a goal of 0\.5/);
});
