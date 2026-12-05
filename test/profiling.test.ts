// Scenario profiles: families, per-step cost, host overhead, per-family bandwidth, repeated runs, dropped records,
// the static instruction mix against the champion, and loom_profile. Fake profile and compile commands; no GPU.
//
//   node --test test/profiling.test.ts

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { resolveConfig } from "../lib/config.ts";
import { defaultRunner } from "../lib/exec.ts";
import { diffResources, parseCompileReport } from "../lib/kernels.ts";
import { loomProfile } from "../lib/loomprofile.ts";
import { analyzeProfile, formatAnalysis, kernelShifts, loadFamilies, mergeProfiles, parseHalStats, parseProfileMeta } from "../lib/profile.ts";
import { updateState } from "../lib/state.ts";
import { tmp } from "./helpers.ts";

const FIX = new URL("./fixtures/profile/", import.meta.url).pathname;
const run = (args: string[]) => defaultRunner(path.join(FIX, "fake_profile.sh"), args);

test("a scenario profile: families, per step, host overhead and the bandwidth a family achieves on its weights", async () => {
  const pkg = tmp("pkg-");
  fs.writeFileSync(path.join(pkg, "m.json"), "{}");
  const out = (await run([pkg, "dec"])).stdout;
  const p = parseHalStats(out)!;
  assert.equal(p.kernels[0].totalMs, 120, "rows of the same kernel from several sessions are summed");
  // Bandwidth is computed for undrafted decode only (a drafted step reads more than one token's experts).
  const meta = { ...parseProfileMeta(out)!, depth: 0 };
  const drafted = analyzeProfile(mergeProfiles([p]), parseProfileMeta(out), {
    families: loadFamilies(path.join(FIX, "families.json"), "/"),
    roofline: { bw: 228e9, weightBytesPerToken: 2.3e9, bytesByKind: { "experts (active)": 987365376 } },
    familyKinds: { "MoE gate/up": ["experts (active)"] },
  });
  assert.equal(drafted.families[0].gbps, undefined, "a drafted profile has no per-family bandwidth");
  const a = analyzeProfile(mergeProfiles([p]), meta, {
    families: loadFamilies(path.join(FIX, "families.json"), "/"),
    roofline: { bw: 228e9, weightBytesPerToken: 2.3e9, bytesByKind: { "experts (active)": 987365376 } },
    familyKinds: { "MoE gate/up": ["experts (active)"] },
  });
  assert.equal(a.busyMs, 134);
  assert.equal(Math.round(a.overheadPct!), 26, "180 ms wall, 134 ms of kernels");
  assert.equal(a.steps, 48);
  assert.equal(Math.round(a.dispatchesPerStep!), 50);
  const moe = a.families.find((f) => f.name === "MoE gate/up")!;
  assert.equal(moe.msPerStep, 2.5);
  assert.equal(Math.round(moe.gbps!), 395, "987 MB per step in 2.5 ms");
  const text = formatAnalysis(a);
  assert.match(text, /^profile dec: GPU busy 134 ms of 180 ms wall \(overhead 25\.6%: host, launches, idle\); 2\.79 ms and 50 dispatches per step over 48 steps/);
  assert.match(text, /MoE gate\/up: 90%, 2500 us\/step, 960 dispatches, 395 GB\/s = 173% of bandwidth/);
});

test("prefill profiles have no per-step bandwidth; dropped records are a loud warning", () => {
  const text = `IREE HAL device statistics:\n  dropped_records=812\n  session=1 dispatch g_gemm_q8_0_k2304  count=48 total=3500.0 ms avg=72.9 ms\n{"scenario": "pf8k", "requests": 1, "prompt_tokens": 8000, "completion_tokens": 2, "steps": 2, "wall_ms": 4000.0}`;
  const a = analyzeProfile(mergeProfiles([parseHalStats(text)!]), parseProfileMeta(text));
  assert.equal(a.steps, undefined);
  assert.equal(a.dropped, 812);
  assert.match(formatAnalysis(a), /WARNING: 812 dispatch records were dropped: these totals undercount/);
});

test("repeated runs: a kernel that moves less than three times its own spread is not a side effect", () => {
  const prof = (attn: number, moe: number) => ({ totalMs: attn + moe, kernels: [{ name: "g_attn", count: 1, totalMs: attn }, { name: "g_moe", count: 1, totalMs: moe }] });
  const champ = mergeProfiles([prof(10, 60), prof(13, 60), prof(10, 61)]);
  const trial = mergeProfiles([prof(12, 66), prof(12, 66), prof(12, 66)]);
  assert.ok(champ.cvPct!.g_attn > 10);
  const shifts = kernelShifts(trial, champ, { minPct: 8, minStepPct: 0.5, cvPct: champ.cvPct });
  assert.deepEqual(shifts.map((s) => s.name), ["g_moe"], "attention's +9% is inside its run-to-run spread; MoE's +10% is not");
});

test("the compile report's row for the named kernel, with its static instruction mix, against the champion's", () => {
  const report = JSON.parse(fs.readFileSync(path.join(FIX, "report.json"), "utf-8"));
  const cur = parseCompileReport(report, "g_ink_attn_q4");
  assert.equal(cur.vgpr, 96, "not the first row's 8");
  assert.deepEqual([cur.instructions, cur.wmma, cur.valu, cur.globalLoads, cur.ldsOps, cur.drains, cur.partialWaits], [691, 16, 286, 7, 33, 13, 14]);
  const prev = { ...cur, vgpr: 88, instructions: 640, wmma: 8, globalLoads: 9 };
  assert.equal(diffResources(prev, cur), "VGPR 96 (+8) LDS 33728 occ 50% (vgpr) ins 691 (+51) valu 286 wmma 16 (+8) dot 40 gload 7 (-2) gload B 28 lds ops 33 drains 13 waits 14");
});

async function profiled(extra: Record<string, unknown> = {}) {
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, commands: { profile: `${FIX}fake_profile.sh {pkg} {scenario}` }, profile: { families: path.join(FIX, "families.json") }, ...extra }, { cwd: ws });
  const mk = (name: string, attn: number) => {
    const p = path.join(ws, name);
    fs.mkdirSync(p);
    fs.writeFileSync(path.join(p, "m.json"), JSON.stringify({ attn }));
    return p;
  };
  updateState(cfg.stateDir, (s) => {
    s.baseline = { label: "t1", pkg: mk("base", 1.5), metrics: {} };
    s.champion = { label: "t4", hash: "h", pkg: mk("champ", 1.0), metrics: {}, ts: "x" } as any;
  });
  const probe = { procs: async () => [], busy: () => [0], tempC: () => 45, exists: () => false, memAvailableBytes: () => 100 * 2 ** 30 };
  return { cfg, deps: { cfg, run: defaultRunner, probe } };
}

test("loom_profile: the champion in a scenario, with the change since the baseline", async () => {
  const w = await profiled();
  const r = await loomProfile(w.deps, { scenario: "dec" });
  assert.match(r, /^champion t4 \(changes vs baseline t1\)/);
  assert.match(r, /attention: \d+%, 208 us\/step, 480 dispatches \(-33% vs baseline\)/);
  assert.match(await loomProfile(w.deps, { scenario: "pf8k" }), /profile pf8k: GPU busy 4400 ms of 4600 ms wall/);
  assert.match(await loomProfile(w.deps, { scenario: "warp" }), /Unknown scenario warp/);
});

test("loom_profile refuses while a trial measures, and when the command cannot take a scenario", async () => {
  const w = await profiled();
  updateState(w.cfg.stateDir, (s) => {
    s.measuring = { trial: "t5", stage: "perf", since: new Date().toISOString() };
  });
  assert.match(await loomProfile(w.deps, { scenario: "dec" }), /A trial or measurement is running/);
  const v = await profiled({ commands: { profile: `${FIX}fake_profile.sh {pkg} dec` } });
  assert.match(await loomProfile(v.deps, { scenario: "pf8k" }), /no \{scenario\} placeholder/);
});

test("a real loom-compile report: the kernel's row is entries.rows, not the residency table that names it first", () => {
  const report = JSON.parse(fs.readFileSync(path.join(FIX, "report-real.json"), "utf-8"));
  assert.equal(report.residency_constraints.rows[0].function, "g_ink_mix2_q4_single", "the table that used to be read first");
  const r = parseCompileReport(report, "g_ink_mix2_q4_single");
  assert.deepEqual([r.vgpr, r.sgpr, r.ldsBytes, r.occupancyPct, r.limiter, r.spills, r.instructions], [81, 24, 320, 100, "max_waves", 0, 953]);
  assert.deepEqual([r.valu, r.salu, r.globalLoads, r.globalLoadBytes, r.ldsOps, r.drains, r.partialWaits], [497, 157, 18, 288, 90, 22, 49]);
  assert.match(diffResources({ ...r, vgpr: 73, instructions: 941 }, r), /^VGPR 81 \(\+8\) LDS 320 occ 100% \(max_waves\) ins 953 \(\+12\)/);
});

test("loom_report: a trial's kernel against the champion's, compiling the champion's report once when it is missing", async () => {
  const { loomReport } = await import("../lib/loomreport.ts");
  const { fakeRunner } = await import("./helpers.ts");
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, commands: { compile: "loom-compile {pkg} --root=@{kernel} --compile-report-output={report}" } }, { cwd: ws });
  const real = fs.readFileSync(path.join(FIX, "report-real.json"), "utf-8");
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.stateDir, "report-t10-g_ink_mix2_q4_single.json"), real);
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t13", hash: "h", pkg: "/pkgs/champ", pkgHash: "abc", metrics: {}, ts: "x" };
  });
  // The champion's build of the kernel: 8 fewer VGPRs, 12 fewer instructions.
  const champ = JSON.parse(real);
  champ.entries.rows[0].target_resources.vector.final.register_count = 73;
  champ.entries.rows[0].instruction_count = 941;
  const f = fakeRunner([[/loom-compile \/pkgs\/champ/, (args) => (fs.writeFileSync(/--compile-report-output=(\S+)/.exec(args.join(" "))![1], JSON.stringify(champ)), { stdout: "" })]]);
  const text = await loomReport({ cfg, run: f.run }, { trial: "t10", kernel: "g_ink_mix2_q4_single" });
  assert.match(text, /^g_ink_mix2_q4_single \(t10 vs champion t13, static, from the compile report\):/);
  assert.match(text, /registers: VGPR 81 \(\+8\), SGPR 24; LDS 320 B; occupancy 100% \(limited by max_waves\)/);
  assert.match(text, /instructions 953 \(\+12\): VALU 497, SALU 157, WMMA 0, dot 0/);
  assert.match(text, /waits: 22 full drains, 49 partial/);
  await loomReport({ cfg, run: f.run }, { trial: "t10", kernel: "g_ink_mix2_q4_single" });
  assert.equal(f.calls.length, 1, "the champion's report is compiled once");
  assert.match(await loomReport({ cfg, run: f.run }, { trial: "t10", kernel: "g_other" }), /No compile report for g_other in t10; it has: g_ink_mix2_q4_single/);
});

test("loom_report does not claim the champion lacks a kernel when its report just is not compiled yet", async () => {
  const { loomReport } = await import("../lib/loomreport.ts");
  const ws = tmp("ws-");
  const cfg = resolveConfig({ workspace: ws, commands: { compile: "loom-compile {pkg} --root=@{kernel} --compile-report-output={report}" } }, { cwd: ws });
  fs.mkdirSync(cfg.stateDir, { recursive: true });
  fs.writeFileSync(path.join(cfg.stateDir, "report-t10-g_ink_mix2_q4_single.json"), fs.readFileSync(path.join(FIX, "report-real.json")));
  updateState(cfg.stateDir, (s) => {
    s.champion = { label: "t13", hash: "h", pkg: "/pkgs/champ", pkgHash: "abc", metrics: {}, ts: "x" };
    s.measuring = { trial: "t14", stage: "perf", since: new Date().toISOString() };
  });
  const run = async () => assert.fail("no compile during a timed stage");
  const text = await loomReport({ cfg, run: run as any }, { trial: "t10", kernel: "g_ink_mix2_q4_single" });
  assert.match(text, /^g_ink_mix2_q4_single \(t10, static/);
  assert.match(text, /no comparison yet: the champion's report is compiled after the timed stage ends/);
  assert.doesNotMatch(text, /has no/);
});
