// loom_microbench (lib/microbench.ts): champion kernels spliced into a bench file with what they reference, real
// loom-benchmark compare output parsed, GB/s and % of the measured ceiling, compile reports against the control.
// Fake loom-benchmark; no GPU.
//
//   node --test test/microbench.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { benchReports, formatMicro, loomMicrobench, parseBenchOutput, spliceFromChampion } from "../lib/microbench.ts";
import { updateState } from "../lib/state.ts";
import { fakeRunner, tmp } from "./helpers.ts";

const OUT = JSON.parse(fs.readFileSync(new URL("./fixtures/bench-compare.json", import.meta.url), "utf-8"));

const PROGRAM = `amdgpu.target<gfx11-generic> @t {subgroup_size = 32}

global.rodata.def @lut : tensor<4xf32> = dense<[1.0, 2.0, 3.0, 4.0]>

func.def inline @helper(%a: f32) -> f32 {
  %b = load @lut
}

kernel.def target(@t) export("g_mv") @g_mv(%n: index) {
  %x = call @helper
}

kernel.def target(@t) export("g_other") @g_other(%n: index) {
  %y = index.constant 1 : index
}
`;

test("a champion kernel is spliced in with everything it references, and nothing the bench file defines itself", () => {
  const bench = `amdgpu.target<gfx11-generic> @t {subgroup_size = 32}\n\nkernel.def target(@t) export("g_mv_v2") @g_mv_v2(%n: index) {\n  %z = index.constant 2 : index\n}\n`;
  const s = spliceFromChampion(bench, [PROGRAM], ["g_mv"]);
  assert.deepEqual(s.added, ["lut", "helper", "g_mv"], "the helper and the data it reads; the target is the bench file's own");
  assert.match(s.text, /^\/\/ From the champion package[\s\S]*global\.rodata\.def @lut[\s\S]*func\.def inline @helper[\s\S]*kernel\.def target\(@t\) export\("g_mv"\)[\s\S]*export\("g_mv_v2"\)/);
  assert.doesNotMatch(s.text, /g_other/);
  assert.deepEqual(spliceFromChampion(bench, [PROGRAM], ["g_nope"]).missing, ["g_nope"]);
});

test("real loom-benchmark compare output: the control and the variant, GB/s, % of the ceiling, the compile report against the control's", () => {
  const rows = parseBenchOutput(OUT, ["bf16_mv_w1_time", "bf16_mv_w2_time"]);
  assert.deepEqual(rows.map((r) => [r.benchmark, r.p50Ns, r.kernels[0], r.correctness]), [
    ["bf16_mv_w1_time", 8340, "g_ink_mv_bf16_k4608_w1_t4", "passed"],
    ["bf16_mv_w2_time", 5847, "g_ink_mv_bf16_k4608_w2_t4", "passed"],
  ]);
  const text = formatMicro(rows, benchReports(OUT), { bytes: 663552, ceilingGBps: 222.32 });
  assert.match(text, /- bf16_mv_w1_time: p50 8\.34 us, min 7\.78 us, 79\.6 GB\/s = 35\.8% of the measured 222\.32 GB\/s ceiling; control; correctness passed/);
  assert.match(text, /- bf16_mv_w2_time: p50 5\.85 us, min 5\.76 us, 113\.5 GB\/s = 51\.0% .*; 29\.9% faster than bf16_mv_w1_time; correctness passed\n {4}g_ink_mv_bf16_k4608_w2_t4: VGPR \d+ \([+-]\d+\)/);
});

test("the tool: the right loom-benchmark call, the measuring hold around it, and no run during a timed stage", async () => {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, venv: "/v", profile: { ceilingGBps: 222.32 } }, { cwd: ws });
  fs.writeFileSync(path.join(ws, "bench.loom"), "check.benchmark<@c> @a_time\n");
  let held: unknown;
  const f = fakeRunner([
    [/^\/v\/bin\/loom-benchmark /, (args) => {
      held = JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf-8")).measuring;
      fs.writeFileSync(args.find((a) => a.startsWith("--output="))!.slice(9), JSON.stringify(OUT));
      return { stdout: "" };
    }],
  ]);
  const text = await loomMicrobench({ cfg, run: f.run }, { file: "bench.loom", benchmarks: ["bf16_mv_w1_time", "bf16_mv_w2_time"], bytes: 663552 });
  const args = f.calls[0].args;
  assert.ok(args.includes("--compare=@bf16_mv_w1_time,@bf16_mv_w2_time") && args.includes("--measure=dispatch_complete") && args.includes("--compile-report=summary") && args.includes("--batch-size=64"));
  assert.deepEqual((held as any)?.trial, "microbench", "held as a measurement while it runs");
  assert.equal(JSON.parse(fs.readFileSync(path.join(cfg.stateDir, "state.json"), "utf-8")).measuring, undefined, "and released");
  assert.match(text, /29\.9% faster than bf16_mv_w1_time/);
  updateState(cfg.stateDir, (s) => {
    s.measuring = { trial: "t9", stage: "perf", since: new Date().toISOString() };
  });
  assert.match(await loomMicrobench({ cfg, run: f.run }, { file: "bench.loom", benchmarks: ["x"] }), /t9 is in a timed stage/);
  assert.equal(f.calls.length, 1);
});

test("integrity timing: the host timer stopping before the kernel finishes fails; launch overhead on a short kernel is a note", async () => {
  const { integrityTiming, integrityCorrectness } = await import("../lib/microbench.ts");
  const run = (host: number, dev: number) => ({ work_items: [{ measurement: { operation_timing_ns: { p50: host } }, profile_replay: { dispatch_timing: { dispatch_distribution: { duration_ns: { p50: dev } } } } }] });
  // The rig-2 bf16 matvec, isolated: host 17.35 us, device 9.86 us.
  const short = integrityTiming(run(17353, 9859))!;
  assert.equal(short.ok, true);
  assert.match(short.text, /^timing ok: host 17\.35 us vs device 9\.86 us per dispatch; launch and sync overhead is 1\.76x the kernel/);
  const unsynced = integrityTiming(run(2000, 9859))!;
  assert.equal(unsynced.ok, false);
  assert.match(unsynced.text, /the host timer stops before the kernel finishes/);
  assert.equal(integrityTiming({ work_items: [{ measurement: {} }] }), undefined);
  // The half-grid variant on rig-2: unwritten outputs stay NaN.
  const bad = { summary: { correctness: { sample_count: 1, failed_sample_count: 1 } }, failed_samples: [{ sample_result: { expectations: { failures: [{ detail: "element at index 32: actual f32 nan is not close to expected f32 29.741464614868164 (atol=0.001, rtol=0.001)" }] } } }] };
  assert.match(integrityCorrectness(bad).text, /^correctness FAILS: element at index 32: actual f32 nan/);
  assert.deepEqual(integrityCorrectness({ summary: { correctness: { sample_count: 1, failed_sample_count: 0 } } }), { ok: true, text: "correctness passed (1 sample)" });
});

test("integrity mode runs each benchmark alone, one dispatch per batch, profiled", async () => {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, venv: "/v" }, { cwd: ws });
  fs.writeFileSync(path.join(ws, "bench.loom"), "check.benchmark<@c> @a_time\n");
  const iso = { summary: { correctness: { sample_count: 1, failed_sample_count: 0 } }, work_items: [{ measurement: { operation_timing_ns: { p50: 17353 } }, profile_replay: { dispatch_timing: { dispatch_distribution: { duration_ns: { p50: 9859 } } } } }] };
  const f = fakeRunner([[/^\/v\/bin\/loom-benchmark /, (args) => (fs.writeFileSync(args.find((a) => a.startsWith("--output="))!.slice(9), JSON.stringify(args.includes("--batch-size=1") ? iso : OUT)), { stdout: "" })]]);
  const text = await loomMicrobench({ cfg, run: f.run }, { file: "bench.loom", benchmarks: ["bf16_mv_w1_time", "bf16_mv_w2_time"], integrity: true });
  const isolated = f.calls.filter((c) => c.args.includes("--batch-size=1"));
  assert.equal(isolated.length, 2);
  assert.ok(isolated.every((c) => c.args.includes("--input-ring-count=1") && c.args.includes("--profile-final-batch=true")));
  assert.match(text, /integrity bf16_mv_w2_time: correctness passed \(1 sample\); timing ok: host 17\.35 us vs device 9\.86 us/);
});
