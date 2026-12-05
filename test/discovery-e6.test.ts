// E6: Cheap TRY items behind opt-in experimental.* flags (PEAK / Kerncap / AsmEvo / Roofline compiler artifacts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/discovery-e6.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { asmevoVarianceGate, checkPeakSingleRegion, classifyKernelRegime, diffHotLoopAsm, validateKerncapReplay } from "../lib/tryflags.ts";

test("PEAK §3.2 single-region check accepts one region and rejects entangled multi-region edits", () => {
  assert.equal(checkPeakSingleRegion(["mainloop", "mainloop"]).ok, true);
  assert.equal(checkPeakSingleRegion(["prologue", "mainloop"]).ok, false);
});

test("Kerncap §5.1 cold-cache replay checks byte-exact output hash and coldCacheFlush", () => {
  const fx = { kernel: "g_ink_moe_m256i", grid: [40, 1, 1] as [number, number, number], block: [256, 1, 1] as [number, number, number], coldCacheFlush: true, inputSha256: "in123", expectedOutputSha256: "out999" };
  assert.equal(validateKerncapReplay(fx, "out999").ok, true);
  assert.equal(validateKerncapReplay(fx, "out000").ok, false);
  assert.equal(validateKerncapReplay({ ...fx, coldCacheFlush: false }, "out999").ok, false);
});

test("AsmEvo §1.4 hot-loop disasm diff and variance-aware commit gate work cleanly", () => {
  const before = "global_load_b128 v[0:3], v4, off\ns_waitcnt vmcnt(0)\nv_wmma_f32_16x16x16_f16 v[8:15], v[0:7], v[0:7], v[8:15]\n";
  const after = "global_load_b128 v[0:3], v4, off\ns_waitcnt vmcnt(0)\ns_waitcnt lgkmcnt(0)\nscratch_store_b32 off, v0, s0\nv_wmma_f32_16x16x16_f16 v[8:15], v[0:7], v[0:7], v[8:15]\n";
  const d = diffHotLoopAsm(before, after);
  assert.equal(d.delta.waitcnt, 1);
  assert.equal(d.delta.scratchSpill, 1);
  assert.equal(d.delta.wmma, 0);

  assert.equal(asmevoVarianceGate({ deltaPct: 1.4, sdPct: 0.4, epsPct: 0.5, kSigma: 2 }).pass, true);
  assert.equal(asmevoVarianceGate({ deltaPct: 0.6, sdPct: 0.4, epsPct: 0.5, kSigma: 2 }).pass, false);
});

test("Roofline compiler-artifact classifier separates bandwidth, near-ridge, and compute regimes on gfx1151", () => {
  assert.equal(classifyKernelRegime({ flops: 10e9, globalBytes: 2e9, ridgeFlopsPerByte: 179 }).regime, "bandwidth");
  assert.equal(classifyKernelRegime({ flops: 170e9, globalBytes: 1e9, ridgeFlopsPerByte: 179 }).regime, "near-ridge");
  assert.equal(classifyKernelRegime({ flops: 500e9, globalBytes: 1e9, ridgeFlopsPerByte: 179 }).regime, "compute");
});
