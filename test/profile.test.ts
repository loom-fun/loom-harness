// Per-kernel feedback from loom-serve's HAL statistics. The fixture is a real decode profile from the Inkling-2
// workspace (bench/prof_decode.log), trimmed.
//
//   node --test test/profile.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { diagnose, floorMsPerToken, parseHalStats, readRoofline } from "../lib/profile.ts";
import { tmp } from "./helpers.ts";

const REAL = fs.readFileSync(new URL("./fixtures/hal-stats-decode.txt", import.meta.url), "utf-8");

test("the real HAL statistics parse: total, kernels sorted by time, units converted", () => {
  const p = parseHalStats(REAL)!;
  assert.ok(Math.abs(p.totalMs - 5429.091) < 1e-6);
  assert.ok(p.kernels.length >= 30);
  for (let i = 1; i < p.kernels.length; i++) assert.ok(p.kernels[i - 1].totalMs >= p.kernels[i].totalMs);
  const mv = p.kernels.find((k) => k.name === "g_mv_q8_0_k2304_t16_q8")!;
  assert.deepEqual([mv.count, Math.round(mv.totalMs * 1000)], [240, 9087]);
  const info = p.kernels.find((k) => k.name === "g_token_info")!;
  assert.ok(Math.abs(info.totalMs - 0.011021) < 1e-9, "us converted to ms");
});

test("text without dispatch lines is not a profile", () => {
  assert.equal(parseHalStats("nothing here"), undefined);
});

const synth = (rows: Array<[string, number, number]>) => ({ totalMs: rows.reduce((a, r) => a + r[2], 0), kernels: rows.map(([name, count, totalMs]) => ({ name, count, totalMs })).sort((a, b) => b.totalMs - a.totalMs) });

test("the diagnosis shows per-token time, the floor, the top kernels and what changed, in under 1 KB", () => {
  const champ = synth([["g_attn", 96, 40], ["g_mv", 240, 30], ["g_norm", 153, 10], ["g_quant", 153, 8], ["g_head", 2, 12]]);
  const trial = synth([["g_attn", 96, 30], ["g_mv", 240, 30], ["g_norm", 153, 10], ["g_quant_fused", 153, 5], ["g_head", 2, 12]]);
  const text = diagnose(trial, champ, { tokens: 10, roofline: { bw: 228e9, weightBytesPerToken: 2.315e9 } });
  assert.match(text, /GPU time per token: 8\.70 ms \(champion 10\.00 ms, -13%\); bandwidth floor 10\.15 ms, so 0\.86x the floor/);
  assert.match(text, /g_attn: 34% of GPU time, 3\.00 ms\/token, 96 calls -25%/);
  assert.match(text, /g_quant_fused: .* new/);
  assert.match(text, /g_quant: no longer dispatched \(was 8% of GPU time\)/);
  assert.match(text, /WARNING: below the bandwidth floor/);
  assert.ok(text.length < 1024, `${text.length} bytes`);
});

test("on the real profile alone (no champion yet) it is still short and leads with the biggest kernels", () => {
  const p = parseHalStats(REAL)!;
  const text = diagnose(p, undefined, { tokens: 72 });
  const lines = text.split("\n");
  assert.match(lines[0], /^GPU time per token: /);
  assert.equal(lines[1], "top kernels:");
  assert.match(lines[2], new RegExp(`^  ${p.kernels[0].name}: `));
  assert.ok(text.length < 1024);
});

test("the roofline file gives the bandwidth floor per token", () => {
  const f = path.join(tmp(), "roofline.json");
  fs.writeFileSync(f, JSON.stringify({ bw: 228e9, weight_bytes_per_token: 2315220368, flops: 4.38e13 }));
  const r = readRoofline(f)!;
  assert.ok(Math.abs(floorMsPerToken(r) - 10.154) < 0.001);
  assert.equal(readRoofline(path.join(tmp(), "missing.json")), undefined);
});

test("a step at or above the floor carries no warning", () => {
  const p = synth([["g_mv", 240, 120]]);
  assert.doesNotMatch(diagnose(p, undefined, { tokens: 10, roofline: { bw: 228e9, weightBytesPerToken: 2.315e9 } }), /WARNING/);
});

test("side effects: the Inkling lever 1a case (an untouched path slowed, some kernels faster and others slower)", async () => {
  const { kernelShifts, sideEffects } = await import("../lib/profile.ts");
  const champ = { totalMs: 100, kernels: [{ name: "g_attn_q1_near", count: 1, totalMs: 20 }, { name: "g_attn_q4_near", count: 1, totalMs: 20 }, { name: "g_dsp_full_v2", count: 1, totalMs: 10 }, { name: "g_moe_gu", count: 1, totalMs: 50 }, { name: "g_tiny", count: 1, totalMs: 0.2 }] };
  const trial = { totalMs: 100, kernels: [{ name: "g_attn_q1_near", count: 1, totalMs: 25 }, { name: "g_attn_q4_near", count: 1, totalMs: 17 }, { name: "g_dsp_full_v2", count: 1, totalMs: 10.3 }, { name: "g_moe_gu", count: 1, totalMs: 50.2 }, { name: "g_tiny", count: 1, totalMs: 0.4 }] };
  const shifts = kernelShifts(trial, champ, { minPct: 8, minStepPct: 0.5 });
  assert.deepEqual(shifts.map((s) => [s.name, Math.round(s.deltaPct)]), [["g_attn_q1_near", 25], ["g_attn_q4_near", -15]], "noise-sized and tiny-kernel moves are ignored");
  const note = sideEffects(shifts, ["q4_near", "dsp_full_v2"])!;
  assert.match(note, /kernels outside the declared ones \(q4_near, dsp_full_v2\) moved: g_attn_q1_near \+25%\. Check whether an edit leaked/);
  assert.match(note, /some kernels got faster \(g_attn_q4_near -15%\) and others slower \(g_attn_q1_near \+25%\): the change may bundle several effects/);
  assert.equal(sideEffects(kernelShifts(trial, champ, { minPct: 8, minStepPct: 0.5 }).filter((s) => s.name.includes("q4")), ["q4_near"]), undefined, "a clean change has no side effects");
});
