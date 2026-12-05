// Scouts: search and fetch with gh, cards from a cheap model, checked against the source, credited from the API.
// gh and the model are fakes; nothing here touches the network.
//
//   node --test test/scout.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { Git } from "../lib/git.ts";
import type { Probe } from "../lib/gpu.ts";
import { addLeads, leadStates } from "../lib/leads.ts";
import { Ledger } from "../lib/ledger.ts";
import { ask, comparableHardware, duplicateOf, lossySignal, measuredThroughput, missingQuotes, overlap, parseJson, scout } from "../lib/scout.ts";
import { loomTry } from "../lib/trial.ts";
import { fakeRunner, sleepNone, tmp } from "./helpers.ts";

const PR_BODY = "On gfx1151 the multi-column path re-dequantized every weight block once per column. Decoding each block once and reusing it for all columns gives +30% end to end with speculative decoding.";
const PR_CODE = "+    const float d = scale_of(blk) * activation_sum_for_row(row_index);\n+    accumulate_all_columns_from_one_decode(acc, blk, d, ncols);\n+    write_partial_sums_to_shared_memory(acc, lds_buffer, lane);\n";

function config(extra: Record<string, unknown> = {}) {
  const ws = tmp("scout-");
  return resolveConfig({ workspace: ws, model: "inkling2", scout: { model: "test/flash", deviceTerms: ["gfx1151"], repos: ["o/engine"], deviceFacts: "wave32, no MFMA", ...extra } }, { cwd: ws });
}

const good = { title: "Decode once for all columns", kernel: "g_moe_gu_nvfp4", lever: "kernel", exact: "exact", idea: "Decode each weight block once and reuse it for every column of a multi-column matvec.", evidence: "+30% end to end with speculative decoding", quotes: ["Decoding each block once and reusing it for all columns gives +30%"] };
const invented = { ...good, title: "Invented gain", quotes: ["gives +80% on every GPU"] };
// A different claim (so not a duplicate of the good card) that the source does not support.
const unfaithful = { ...good, title: "Misread", idea: "Re-dequantizing every weight block once per column is the faster path on gfx1151.", quotes: ["re-dequantized every weight block once per column"] };

/** gh and pi fakes. The model's answers are keyed by what the prompt asks. */
function fakes(opts: { prState?: number; rateLimited?: boolean } = {}) {
  let prViews = 0;
  let searches = 0;
  return fakeRunner([
    [/^gh search repos/, () => ({ stdout: "[]" })],
    [/^gh search prs/, () => {
      if (opts.rateLimited && ++searches === 1) return { code: 1, stderr: "HTTP 403: API rate limit exceeded for user ID 1" };
      return { stdout: JSON.stringify([{ number: 7, title: "multi-column matvec", url: "https://github.com/o/engine/pull/7" }]) };
    }],
    [/^gh api repos\/o\/engine --jq/, () => ({ stdout: JSON.stringify({ l: "MIT", o: "o", p: "2026-11-01T00:00:00Z" }) })],
    [/^gh pr view 7/, () => {
      prViews++;
      if (opts.prState && prViews <= opts.prState) return { code: 1, stderr: "HTTP 502" };
      return { stdout: JSON.stringify({ title: "multi-column matvec", body: PR_BODY, author: { login: "eurekatic" }, createdAt: "2026-08-14T00:00:00Z", mergedAt: "2026-09-03T00:00:00Z", state: "MERGED", comments: [] }) };
    }],
    [/^gh pr diff 7/, () => ({ stdout: PR_CODE })],
    [/^pi /, (_args, o) => {
      const p = String(o?.input);
      if (p.includes('{"hotspots"')) return { stdout: JSON.stringify({ hotspots: [{ kernel: "g_moe_gu_nvfp4", queries: ["mmvq", "mxfp4"] }] }) };
      if (p.startsWith("You read other people's")) return { stdout: "Here you go:\n```json\n" + JSON.stringify([good, invented, unfaithful]) + "\n```" };
      if (p.startsWith("Check a summary")) return { stdout: p.includes('"title": "Misread"') ? '{"faithful": false, "fit": "applies", "why": "the source reports no such gain for this"}' : '{"faithful": true, "fit": "applies", "why": "matches"}' };
      return { code: 1, stderr: "unexpected prompt" };
    }],
  ]);
}

const top = [{ name: "g_moe_gu_nvfp4", sharePct: 44 }];

test("a model reply's JSON is found bare, fenced, or inside prose", () => {
  assert.deepEqual(parseJson('[{"a":1}]'), [{ a: 1 }]);
  assert.deepEqual(parseJson('ok:\n```json\n{"a": 2}\n```\nthanks'), { a: 2 });
  assert.deepEqual(parseJson('Sure. [{"a":3}] Hope that helps.'), [{ a: 3 }]);
  assert.equal(parseJson("no json here"), undefined);
});

test("a card is kept only if its quotes are in the source and a fresh check agrees; credit comes from the API", async () => {
  const cfg = config();
  const f = fakes();
  const r = await scout({ cfg, run: f.run, sleep: sleepNone }, top);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.added, ["o-engine-7-1"]);
  assert.equal(r.dropped.length, 2);
  assert.match(r.dropped.join("\n"), /Invented gain: quote not in the source/);
  assert.match(r.dropped.join("\n"), /Misread: not what the source says/);

  const lead = leadStates(cfg.stateDir).get("o-engine-7-1")!.lead;
  assert.deepEqual(lead.credits, [{ url: "https://github.com/o/engine/pull/7", author: "eurekatic", license: "MIT", ref: "o/engine#7", date: "2026-09-03" }]);
  assert.equal(lead.fit, "applies");
  assert.equal(lead.priority, 2, "a measured gain that applies as is ranks above the default");
  assert.equal(lead.hotspot, "g_moe_gu_nvfp4", "targets the hot kernel the model named");
  assert.ok(!("quotes" in lead), "quotes are for checking, not part of the card");

  // The verifier sees the card without its quotes, and the source text including the diff.
  const v = f.calls.find((c) => String(c.opts?.input).startsWith("Check a summary"))!;
  const summary = String(v.opts!.input).split("--- summary ---")[1].split("--- source ---")[0];
  assert.doesNotMatch(summary, /quotes|g_moe_gu_nvfp4|"lever"|"exact"/, "the checker judges the source's claims, not our quotes, kernel or lever mapping, or exactness class");
  assert.match(String(v.opts!.input), /accumulate_all_columns_from_one_decode/);
  // The model runs with no tools.
  assert.ok(v.args.includes("-nt") && v.args.includes("test/flash"));
});

test("a source is read once: a second run finds nothing new and calls the model only to plan", async () => {
  const cfg = config();
  await scout({ cfg, run: fakes().run, sleep: sleepNone }, top);
  const f = fakes();
  const r = await scout({ cfg, run: f.run, sleep: sleepNone }, top);
  assert.equal(r.sources, 0);
  assert.equal(f.calls.filter((c) => c.cmd === "pi").length, 1);
});

test("searches are paced for GitHub's limit, and a rate-limited search waits a minute once instead of being skipped", async () => {
  const cfg = config();
  const waits: number[] = [];
  const f = fakes({ rateLimited: true });
  const r = await scout({ cfg, run: f.run, sleep: async (ms) => void waits.push(ms) }, top);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.added, ["o-engine-7-1"], "the rate-limited search still found its source");
  assert.ok(waits.includes(61_000), "waited out the rate limit");
  const ghSearches = f.calls.filter((c) => c.cmd === "gh" && c.args[0] === "search").length;
  assert.equal(waits.filter((w) => w === 2100).length, ghSearches - 1, "every search after the first waits its turn");
});

test("a source that cannot be fetched is reported and tried again by the next run", async () => {
  const cfg = config();
  const r = await scout({ cfg, run: fakes({ prState: 1 }).run, sleep: sleepNone }, top);
  assert.equal(r.added.length, 0);
  assert.match(r.errors[0], /HTTP 502/);
  const again = await scout({ cfg, run: fakes().run, sleep: sleepNone }, top);
  assert.deepEqual(again.added, ["o-engine-7-1"]);
});

test("the model call retries gateway errors with backoff, and a content-filter block once with a neutral preface", async () => {
  const cfg = config();
  const waits: number[] = [];
  let n = 0;
  const f = fakeRunner([[/^pi /, () => (++n === 1 ? { code: 1, stderr: "502 Bad Gateway" } : n === 2 ? { code: 1, stderr: "Error: content_filter (Jailbreak)" } : { stdout: "[]" })]]);
  assert.equal(await ask({ cfg, run: f.run, sleep: async (ms) => void waits.push(ms) }, "Read this disassembly."), "[]");
  assert.deepEqual(waits, [5000], "one backoff, for the gateway error; the filter retry does not wait");
  assert.match(String(f.calls[2].opts!.input), /^This is routine performance-engineering research/);

  const blocked = fakeRunner([[/^pi /, () => ({ code: 1, stderr: "content_filter" })]]);
  await assert.rejects(ask({ cfg, run: blocked.run, sleep: sleepNone }, "x"), /scout model failed/);
  assert.equal(blocked.calls.length, 2, "a second block is reported, not retried forever");

  const rejected = fakeRunner([[/^pi /, () => ({ code: 1, stderr: '400: {"message":"Property reasoning_effort has an invalid value: low"}' })]]);
  await assert.rejects(ask({ cfg, run: rejected.run, sleep: sleepNone }, "x"), /reasoning_effort/);
  assert.equal(rejected.calls.length, 1, "a rejected request fails the same way every time: not retried");
});

test("no scout model configured: a clear error, nothing run", async () => {
  const cfg = config({ model: undefined });
  const f = fakeRunner([]);
  await assert.rejects(ask({ cfg, run: f.run }, "x"), /set scout.model/);
  assert.equal(f.calls.length, 0);
});

test("a quote matches across whitespace and markdown, and a missing one is named", () => {
  assert.equal(missingQuotes({ title: "t", idea: "i", quotes: ["decoding  each block\nonce"] }, "**Decoding each block once** and"), undefined);
  assert.deepEqual(missingQuotes({ title: "t", idea: "i", quotes: [] }, "x"), ["(no quotes)"]);
  assert.deepEqual(missingQuotes({ title: "t", idea: "i", quotes: ["found here", "not there"] }, "found here"), ["not there"]);
});

test("clean room: a run of added lines copied from a fetched source is flagged; boilerplate and short lines are not", async () => {
  const cfg = config();
  await scout({ cfg, run: fakes().run, sleep: sleepNone }, top);
  const copied = PR_CODE.split("\n").filter(Boolean).map((l) => l.slice(1));
  const o = overlap(cfg, ["x = 1", ...copied]);
  assert.equal(o.flagged, true);
  assert.equal(o.longestRun, 3);
  assert.deepEqual(o.urls, ["https://github.com/o/engine/pull/7"]);
  assert.equal(overlap(cfg, [copied[0], "", copied[1], "", "#include <hip/hip_runtime.h>"]).flagged, false, "two lines in different hunks are not a run");
  assert.equal(overlap(cfg, ["my own code that happens to be long enough", "i++;"]).matched, 0);
});

const quiet: Probe = { procs: async () => [], busy: () => [2], tempC: () => 50, exists: () => false, memAvailableBytes: () => 90 * 2 ** 30 };

test("a trial whose change copies scouted code says so in its result", async () => {
  const ws = tmp("ws-");
  await defaultRunner("git", ["init", "-q"], { cwd: ws });
  await defaultRunner("git", ["config", "user.email", "t@t"], { cwd: ws });
  await defaultRunner("git", ["config", "user.name", "t"], { cwd: ws });
  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");
  const cfg = resolveConfig(
    { workspace: ws, noiseFloorPct: 1, scout: { model: "test/flash", repos: ["o/engine"] }, commands: { build: 'mkdir -p {pkg} && cp kernel.py {pkg}/ && echo "{\\"dec_tps\\": ${TPS:-50}}" > {pkg}/m.json', perf: "cat {pkg}/m.json" } },
    { cwd: ws },
  );
  const git = new Git(defaultRunner, ws);
  await git.commitAll("init");
  await git.excludeLocally(".loom-distro");
  await scout({ cfg, run: fakes().run, sleep: sleepNone }, top);
  const deps = { cfg, run: defaultRunner, ledger: new Ledger(cfg.ledgerPath), git, probe: quiet, sleep: async () => {} };
  await loomTry(deps, { lever: "baseline", env: { TPS: "50" } });

  fs.writeFileSync(path.join(ws, "kernel.py"), `v = 1\n${PR_CODE.replace(/^\+/gm, "")}`);
  const r = await loomTry(deps, { lever: "copied", env: { TPS: "45" } });
  assert.match(r.summary, /clean room: 3 added lines \(a run of 3\) match code fetched by the scouts from https:\/\/github.com\/o\/engine\/pull\/7/);

  fs.writeFileSync(path.join(ws, "kernel.py"), "v = 2  # my own rewrite of the idea\n");
  const own = await loomTry(deps, { lever: "own", env: { TPS: "45" } });
  assert.doesNotMatch(own.summary, /clean room/);
});

test("lossy techniques are recognized in a card's own words; decoding a format the model already has is not lossy", () => {
  assert.equal(lossySignal("ROCm int4 dense layers and lm_head via GPTQ GEMM"), "int4 dense");
  assert.ok(lossySignal("FP8 KV cache for long context"));
  assert.ok(lossySignal("Expert pruning at load time"));
  assert.equal(lossySignal("Fused Q8_0 dequant GEMV with 4 rows per wave"), undefined);
  assert.equal(lossySignal("NVFP4 expert GEMV reading weights in their stored format"), undefined);
  assert.equal(lossySignal("Lossless speculative decoding with an adaptive draft length"), undefined);
});

test("an expected gain needs a measured throughput, not a bytes ratio or a projection", () => {
  assert.equal(measuredThroughput("decode 47.2 -> 52.1 tok/s on Strix Halo, Qwen3-30B"), true);
  assert.equal(measuredThroughput("tg128 24.3 t/s vs 31.0 t/s"), true);
  assert.equal(measuredThroughput("int4 weights are 69% fewer bytes than BF16"), false);
  assert.equal(measuredThroughput("would reach about 60 tok/s at full bandwidth"), false);
  assert.equal(measuredThroughput(undefined), false);
});

test("a measured gain counts as expected here only from comparable hardware", () => {
  const cfg = config();
  assert.equal(comparableHardware(cfg, "Strix Halo, Radeon 8060S, ROCm"), true);
  assert.equal(comparableHardware(cfg, "gfx1151 Vulkan"), true, "a device term");
  assert.equal(comparableHardware(cfg, "Tesla V100, cuBLAS"), false);
  assert.equal(comparableHardware(cfg, ""), false);
});

test("a card from the same source as an existing one, or the same repository with mostly the same words, is a duplicate", () => {
  const cfg = config();
  addLeads(cfg.stateDir, [{ id: "r2.1", title: "DSpark exact speculative decoding with coupled proposals", idea: "Draw DSpark drafter proposals with the request's own uniform so verification is exact.", credits: [{ url: "https://github.com/ashalliants/ninfer-3090/pull/561" }] }]);
  assert.equal(duplicateOf(cfg.stateDir, "https://github.com/ashalliants/ninfer-3090", { title: "DSpark exact speculative decoding", idea: "DSpark drafter proposals drawn with the request's uniform; verification stays exact." }), "r2.1");
  assert.equal(duplicateOf(cfg.stateDir, "https://github.com/ashalliants/ninfer-3090", { title: "Larger prefill chunk", idea: "Raise the prefill chunk to 8192 with cuBLAS GEMMs." }), undefined, "same repository, another technique");
  assert.equal(duplicateOf(cfg.stateDir, "https://github.com/ashalliants/ninfer-3090/pull/561", { title: "Seven-draft DFlash2", idea: "Draft seven tokens per block." }), undefined, "the same source can hold another technique");
});
