// loom_profile's timeline mode (redesign F7): profile_hal.py --timeline reads the HAL timeline of the measured requests
// with the workspace's irpf_trace.py and samples gpu_metrics; the harness turns it into evidence with verdicts. A
// stand-in reader and profile command; no GPU.
//
//   node --test test/profile-timeline.test.ts

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { loomProfile } from "../lib/loomprofile.ts";
import { formatTimeline, kernelVerdict, parseHalStats, parseTimeline, type Timeline } from "../lib/profile.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const FIX = new URL("./fixtures/", import.meta.url).pathname;

test("timeline.py: the measured window after the marker, host gaps by neighbours, per-call spread, clocks; a statistics block the harness parses", () => {
  const r = spawnSync("python3", [path.join(FIX, "timeline_cases.py")], { encoding: "utf-8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^OK/);
});

const base: Timeline = {
  window: "after the warm-up marker", span_ms: 1420, busy_ms: 1386, busy_pct: 97.6, idle_ms: 34, dispatches: 44533, small_gap_us: 5, idle_small_ms: 27, mean_gap_us: 0.77, host_gap_us: 100,
  host_gaps: { count: 32, total_ms: 7, pairs: [{ after: "g_dsp_kv_store_swa", before: "g_dsp_prepare", count: 32, total_ms: 7 }] },
  instrumentation_ms: 98, top: [{ name: "g_ink_moe_gu", count: 1408, total_ms: 346.4, min_us: 130, mean_us: 246, max_us: 431, distinct_grids: 2 }, { name: "g_head_mv", count: 32, total_ms: 73, min_us: 2280, mean_us: 2290, max_us: 2300, distinct_grids: 1 }],
  trace: "/x/dec.trace.json",
  metrics: { samples: 70, throttle: { spl: 231, fppt: 3299 }, gfxclk_mhz: { mean: 2300, min: 2100, max: 2600 }, gfx_maxfreq_mhz: { mean: 2500, min: 2180, max: 2900 }, socket_mw: { mean: 67000, min: 64000, max: 70000 } },
};

test("formatTimeline: device-bound, power-limited, data-dependent spread, instrumentation and the trace", () => {
  const t = formatTimeline(base, 32);
  assert.match(t, /^timeline \(after the warm-up marker\): GPU busy 97\.6% of 1420\.0 ms; 44533 dispatches, 1392\/step/);
  assert.match(t, /idle 34\.0 ms \(2\.4%\): 27\.0 ms in gaps < 5 us \(mean gap 0\.77 us, 0\.84 ms\/step\), 7\.0 ms in 32 host gaps >= 100 us \(g_dsp_kv_store_swa -> g_dsp_prepare 32x 7\.0 ms\)/);
  assert.match(t, /-> device-bound: removing every gap would save at most 2\.4% of the span; the kernels are the lever/);
  assert.match(t, /clocks: gfxclk 2300 MHz mean \(2100-2600\), limit 2500 MHz \(2180-2900\), socket 67\.0 W; throttle residency: spl \+231, fppt \+3299/);
  assert.match(t, /-> power-limited \(PPT\)/);
  assert.match(t, /profiling adds ~98\.0 ms \(~2\.2 us per dispatch, 6\.9% of the span\)/);
  assert.match(t, /g_ink_moe_gu: 1408 calls, 130\.0-431\.0 us \(mean 246\.0\), 2 grids\n {4}-> imbalanced: 3\.3x per-call spread on 2 grids is data-dependent .*wg_timeline_probe.* \(at a power-limited 2300 MHz\)/);
  assert.match(t, /g_head_mv: 32 calls, 2280\.0-2300\.0 us \(mean 2290\.0\), 1 grid$/m, "no spread note for a steady kernel");
  assert.match(t, /Perfetto trace: \/x\/dec\.trace\.json/);
});

test("formatTimeline: an idle-heavy span, thermal throttling, dropped records, no clocks, and no per-step numbers for prefill", () => {
  const t = formatTimeline({ ...base, busy_pct: 80, idle_ms: 284, host_gaps: { count: 2, total_ms: 200, pairs: [] }, dropped_records: 12, metrics: { ...base.metrics!, throttle: { thm_gfx: 40, fppt: 10 } } });
  assert.match(t, /-> 20\.0% of the span is idle \(14\.1% in host gaps\): fewer launches, fusion or removing host round-trips can win up to that/);
  assert.match(t, /WARNING: 12 profile records were dropped/);
  assert.match(t, /-> thermal limit \(thm_gfx 40\)/);
  assert.doesNotMatch(t, /power-limited|\/step/);
  assert.match(formatTimeline({ ...base, metrics: { error: "no /sys/class/drm/card*/device/gpu_metrics" } }), /clocks: not sampled \(no \/sys\/class\/drm/);
});

async function profiled(extra: Record<string, unknown> = {}) {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, commands: { profile: `${FIX}profile/fake_profile_timeline.sh {pkg} {scenario}` }, ...extra }, { cwd: ws });
  const pkg = path.join(ws, "champ");
  fs.mkdirSync(pkg);
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t41", hash: "h", pkg, metrics: {}, ts: "x" } as any;
  });
  const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  return { cfg, pkg, deps: { cfg, run: defaultRunner, probe } };
}

test("loom_profile with profile.timeline: passes the bundle path and the workspace's tools, caches apart, and reports the timeline", async () => {
  const w = await profiled({ profile: { timeline: { reader: "{workspace}/prof/tools/irpf_trace.py", metrics: "{workspace}/prof/tools/gpu_metrics.py" } } });
  const r = await loomProfile(w.deps, { scenario: "dec" });
  const args = fs.readFileSync(path.join(w.pkg, "args.txt"), "utf-8").trim().split("\n");
  assert.deepEqual(args, [w.pkg, "dec", "--timeline", path.join(w.cfg.stateDir, "profiles", "champ.dec-timeline.irpf"), "--irpf-reader", path.join(w.cfg.workspace, "prof/tools/irpf_trace.py"), "--gpu-metrics", path.join(w.cfg.workspace, "prof/tools/gpu_metrics.py")]);
  assert.ok(fs.existsSync(path.join(w.cfg.stateDir, "profiles", "champ.dec-timeline.json")), "cached apart from statistics runs");
  assert.equal((await import("../lib/state.ts")).readState(w.cfg.stateDir).lastProfile?.scenario, "dec-timeline", "recorded for 'profile first'");
  assert.match(r, /^champion t41\nprofile dec: GPU busy 446 ms of 1500 ms wall/);
  assert.match(r, /timeline \(after the warm-up marker\): GPU busy 97\.6% of 1420\.0 ms; 44533 dispatches, 1392\/step/);
  assert.match(r, /-> power-limited \(PPT\)/);
  assert.equal(parseTimeline(r), undefined, "the report is text, not the raw line");
  assert.equal(parseHalStats(fs.readFileSync(path.join(w.cfg.stateDir, "profiles", "champ.dec-timeline.json"), "utf-8").replace(/\\n/g, "\n"))!.kernels.length, 2);
});

test("loom_profile without profile.timeline runs the statistics command unchanged", async () => {
  const w = await profiled();
  await loomProfile(w.deps, { scenario: "dec" });
  assert.deepEqual(fs.readFileSync(path.join(w.pkg, "args.txt"), "utf-8").trim().split("\n"), [w.pkg, "dec"]);
  assert.doesNotMatch(await loomProfile(w.deps, { scenario: "dec" }), /timeline/);
});

test("kernelVerdict: bandwidth, spills, occupancy, imbalance, else the experiment that would decide", () => {
  const k = { name: "g", count: 10, total_ms: 1, min_us: 100, mean_us: 100, max_us: 110, distinct_grids: 1 };
  assert.match(kernelVerdict(k, { occupancyPct: 12 }, 82)!, /^bandwidth-bound \(82% of the read ceiling\)/, "bandwidth first");
  assert.match(kernelVerdict(k, { spills: 3, occupancyPct: 12 }, 40)!, /^3 register spills/);
  assert.match(kernelVerdict(k, { occupancyPct: 25, limiter: "vgpr", drains: 13 }, undefined)!, /^occupancy-limited \(25%, by vgpr, 13 full drains\)/);
  assert.match(kernelVerdict({ ...k, max_us: 300 }, { occupancyPct: 50 }, undefined)!, /^imbalanced: 3\.0x per-call spread on 1 grid/);
  assert.match(kernelVerdict(k, { occupancyPct: 50 }, 30)!, /^no witness decides: run a differential experiment/);
  assert.equal(kernelVerdict(k, undefined, undefined), undefined, "nothing to say without witnesses");
});

test("loom_profile timeline: the hot kernel's compile report (compiled once) and its share give a verdict", async () => {
  const count = path.join(tmp(), "compiles");
  const report = JSON.stringify({ entries: { rows: [{ function: "g_ink_moe_gu_nvfp4", target_resources: { vector: { final: { register_count: 184 } }, occupancy_percent: 25, limiting_resource: "vgpr" }, wait_plan: { full_drain_count: 3 } }] } });
  const w = await profiled({
    commands: { profile: `${FIX}profile/fake_profile_timeline.sh {pkg} {scenario}`, compile: `echo x >> ${count}; printf '%s' '${report}' > {report}` },
    profile: { timeline: { reader: "/r.py" } },
  });
  const r = await loomProfile(w.deps, { scenario: "dec" });
  assert.match(r, /g_ink_moe_gu_nvfp4 \(77\.6% of kernel time\): 1408 calls, 130\.0-431\.0 us \(mean 246\.0\), 2 grids; VGPR 184, occ 25% \(vgpr\), 3 drains, 0 spills\n {4}-> occupancy-limited \(25%, by vgpr, 3 full drains\).* \(at a power-limited 2300 MHz\)/);
  await loomProfile(w.deps, { scenario: "dec" });
  assert.equal(fs.readFileSync(count, "utf-8").trim().split("\n").length, 1, "one compile per package and kernel");
});

test("roofline: a hot kernel with a static-shape microbenchmark gets the roofline verdict at the measured clock, timed once", async () => {
  // loom-benchmark stand-in (a fixture: the temp directory is noexec): writes its JSONL and counts runs.
  const venv = path.join(FIX, "roofline", "venv");
  const benchRuns = path.join(tmp("runs-"), "bench-runs");
  process.env.FAKE_BENCH_RUNS = benchRuns;
  const tools = tmp("tools-");
  const seen = path.join(tools, "args");
  fs.writeFileSync(path.join(tools, "kernel_roofline.py"), `import json, sys\nopen(${JSON.stringify(seen)}, "w").write(" ".join(sys.argv[1:]))\nprint(json.dumps([{"verdict": "dram_or_cache_bw-bound (92% of roof)", "utilisation": {"dram_or_cache_bw": 0.92, "valu_issue": 0.04}}]))\n`);
  const w = await profiled({
    venv,
    python: spawnSync("sh", ["-c", "command -v python3"], { encoding: "utf-8" }).stdout.trim(),
    profile: { timeline: { reader: "/r.py", roofline: path.join(tools, "kernel_roofline.py") }, families: [["MoE gate/up", "^g_ink_moe_gu"]], microbench: { "MoE gate/up": "prof/moe_gu_static.loom", g_missing: "prof/none.loom" } },
  });
  fs.mkdirSync(path.join(w.cfg.workspace, "prof"));
  fs.writeFileSync(path.join(w.cfg.workspace, "prof", "moe_gu_static.loom"), "// static shape\n");
  const r = await loomProfile(w.deps, { scenario: "dec" });
  assert.match(r, /g_ink_moe_gu_nvfp4[^\n]*\n {4}-> roofline \(prof\/moe_gu_static\.loom at 2300 MHz\): dram_or_cache_bw-bound \(92% of roof\) \(at a power-limited 2300 MHz\)/);
  assert.match(fs.readFileSync(seen, "utf-8"), /\.jsonl --sclk-mhz 2300 --dram-GBps 223 --json$/, "the clock this profile measured, the read ceiling");
  await loomProfile(w.deps, { scenario: "dec" });
  assert.equal(fs.readFileSync(benchRuns, "utf-8").trim().split("\n").length, 1, "timed once per bench content");
  delete process.env.FAKE_BENCH_RUNS;
});

test("roofline: benchFor picks the kernel's own bench, else its family's; a missing bench file is reported", async () => {
  const { benchFor, roofFor } = await import("../lib/roofline.ts");
  const fam: [string, RegExp][] = [["MoE", /^g_moe/]];
  assert.equal(benchFor({ g_moe_a: "a.loom", MoE: "m.loom" }, fam, "g_moe_a"), "a.loom");
  assert.equal(benchFor({ MoE: "m.loom" }, fam, "g_moe_b"), "m.loom");
  assert.equal(benchFor({ MoE: "m.loom" }, fam, "g_attn"), undefined);
  assert.equal(benchFor(undefined, fam, "g_moe_b"), undefined);
  const w = await profiled({ profile: { timeline: { reader: "/r.py", roofline: "/k.py" } } });
  assert.deepEqual(await roofFor({ cfg: w.cfg, run: w.deps.run }, "prof/none.loom", 2300), { error: "microbenchmark prof/none.loom not found" });
  const n = await profiled({ profile: { timeline: { reader: "/r.py" } } });
  assert.deepEqual(await roofFor({ cfg: n.cfg, run: n.deps.run }, "x.loom", 2300), { error: "no roofline tool (profile.timeline.roofline)" });
});
