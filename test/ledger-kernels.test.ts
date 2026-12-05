// The ledger's append/query/levers behaviour and compile-report parsing.
//
//   node --test test/ledger-kernels.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { checkBudgets, countAsm, diffResources, parseCompileReport } from "../lib/kernels.ts";
import { Ledger, comparable, formatRow } from "../lib/ledger.ts";
import { tmp } from "./helpers.ts";

const newLedger = () => new Ledger(path.join(tmp(), "experiments.jsonl"));

test("append then read round-trips, and a torn last line is skipped", () => {
  const l = newLedger();
  l.append({ kind: "variant", label: "a", metrics: { dec_tps: 48.6 } });
  fs.appendFileSync(l.file, '{"kind":"variant","label":"torn"');
  const rows = l.read();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].label, "a");
});

test("query filters by env key and value, label and text", () => {
  const l = newLedger();
  l.append({ kind: "variant", label: "t128", env: { MOE_TILE: "128" }, verdict: "better" });
  l.append({ kind: "variant", label: "t64", env: { MOE_TILE: "64" }, verdict: "worse" });
  l.append({ kind: "lever", lever: "far-merge", outcome: "rejected", reason: "VGPR 243 > 216" });
  assert.equal(l.query({ envKey: "MOE_TILE" }).length, 2);
  assert.equal(l.query({ envKey: "MOE_TILE", envValue: "64" })[0].label, "t64");
  assert.equal(l.query({ text: "vgpr" })[0].lever, "far-merge");
  assert.equal(l.query({ kind: "variant", limit: 1 })[0].label, "t64");
});

test("levers() reports the newest status of each lever, so a reopened lever is open", () => {
  const l = newLedger();
  l.append({ kind: "lever", lever: "slc", outcome: "rejected", reason: "page-table controlled" });
  l.append({ kind: "lever", lever: "tile", outcome: "open" });
  l.append({ kind: "lever", lever: "tile", outcome: "kept", reason: "+4.5% decode" });
  const by = Object.fromEntries(l.levers().map((x) => [x.lever, x.outcome]));
  assert.deepEqual(by, { slc: "rejected", tile: "kept" });
});

test("rows from different SDKs or GPUs are not comparable", () => {
  assert.equal(comparable({ sdk: "0.1.0" }, { sdk: "0.2.0" }).ok, false);
  assert.equal(comparable({ sdk: "0.2.0", gpu: "gfx1151" }, { sdk: "0.2.0" }).ok, true);
});

test("formatRow is one short line", () => {
  const l = newLedger();
  const e = l.append({ kind: "variant", label: "a", env: { X: "1" }, metrics: { dec_tps: 48.62 }, verdict: "better" });
  const line = formatRow(e);
  assert.ok(!line.includes("\n"));
  assert.match(line, /dec_tps=48\.6/);
});

const report = JSON.parse(fs.readFileSync(new URL("./fixtures/compile-report.json", import.meta.url), "utf-8"));

test("a compile report parses to resources", () => {
  const r = parseCompileReport(report);
  assert.equal(r.vgpr, 255);
  assert.equal(r.ldsBytes, 41600);
  assert.equal(r.occupancyPct, 31);
  assert.equal(r.limiter, "amdgpu.vgpr");
  assert.equal(r.drains, 52);
});

test("budgets name what is over, and say nothing when within", () => {
  const r = parseCompileReport(report);
  const v = checkBudgets("flash2_swa", r, { vgpr: 216, ldsBytes: 65536, minOccupancyPct: 0 });
  assert.deepEqual(v, ["flash2_swa: VGPR 255 > budget 216"]);
  assert.deepEqual(checkBudgets("k", { vgpr: 200, ldsBytes: 1000 }, { vgpr: 216, ldsBytes: 65536, minOccupancyPct: 0 }), []);
});

test("against the champion's build of the kernel, registers are judged by occupancy, not by the VGPR budget", () => {
  const b = { vgpr: 216, ldsBytes: 65536, minOccupancyPct: 0 };
  const champ = { vgpr: 224, occupancyPct: 37, ldsBytes: 36864 };
  // More VGPRs at the same occupancy: no violation (the budget alone would have refused 232).
  assert.deepEqual(checkBudgets("moe", { vgpr: 232, occupancyPct: 37, ldsBytes: 36864 }, b, champ), []);
  // A lower occupancy tier than the champion's: refused, with both register counts.
  assert.deepEqual(checkBudgets("moe", { vgpr: 256, occupancyPct: 31, limiter: "vgpr", ldsBytes: 36864 }, b, champ), [
    "moe: occupancy 31% < the champion's 37% (VGPR 256 vs 224, limited by vgpr)",
  ]);
  // A new kernel (no champion build) or an unknown occupancy keeps the absolute budget.
  assert.deepEqual(checkBudgets("new", { vgpr: 232, occupancyPct: 37 }, b), ["new: VGPR 232 > budget 216"]);
  assert.deepEqual(checkBudgets("moe", { vgpr: 232 }, b, champ), ["moe: VGPR 232 > budget 216"]);
  // Spills and LDS are budgeted either way.
  assert.deepEqual(checkBudgets("moe", { vgpr: 200, occupancyPct: 37, spills: 4, ldsBytes: 70000 }, b, champ), ["moe: LDS 70000 B > budget 65536 B", "moe: 4 spills"]);
});

test("a diff against the previous report shows the change", () => {
  const prev = { ...parseCompileReport(report), vgpr: 241 };
  assert.match(diffResources(prev, parseCompileReport(report)), /VGPR 255 \(\+14\)/);
});

test("asm counting", () => {
  const asm = "  v_wmma_f32_16x16x16_f16 v[0:7]\n  v_add_f32 v1, v2\n  s_waitcnt 0\n  ; comment\n";
  assert.deepEqual(countAsm(asm), { instructions: 3, wmma: 1 });
});
