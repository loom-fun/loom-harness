// Job (B) B4+B5: KernelPro 5-tuple micro-diagnostics + Atrex dispatch-share check + AgentKernelArena boundary shapes.
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/kernelgen-b4b5.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { diagnoseTrialSignals } from "../lib/microdiag.ts";
import { DEFAULT_BOUNDARY_CASES, REQUIRED_BOUNDARY_CATEGORIES, validateBoundaryCoverage } from "../lib/boundaryshapes.ts";

test("KernelPro 5-tuple diagnostics rank critical/high/medium root causes and catch Atrex fallback illusion", () => {
  const findings = diagnoseTrialSignals({
    powerFlaggedReasons: ["GFX thermal throttle engaged: thm_gfx +42"],
    kernels: [
      { kernel: "g_ink_moe_m256i", vgprBefore: 160, vgprAfter: 204, wavesBefore: 4, wavesAfter: 2, spillBytesBefore: 0, spillBytesAfter: 64, drainsBefore: 10, drainsAfter: 17, wmmaCount: 100, valuCount: 236 },
    ],
    declaredKernels: ["g_ink_moe_m256i", "g_ink_unused_fallback"],
    dispatches: [
      { kernel: "g_ink_moe_m256i", sharePct: 34.0 },
      { kernel: "g_other_kernel", sharePct: 66.0 },
    ],
    gpuBusyPct: 78.5,
    achievedDramGBs: 235,
    peakDramGBs: 252,
  });

  const ids = findings.map((f) => f.id);
  assert.ok(ids.includes("power-thermal-throttle"));
  assert.ok(ids.includes("register-spill"));
  assert.ok(ids.includes("vgpr-occ-cliff"));
  assert.ok(ids.includes("wait-drain-regression"));
  assert.ok(ids.includes("wmma-saturation"));
  assert.ok(ids.includes("dram-bandwidth-ceiling"));
  assert.ok(ids.includes("host-launch-gap"));
  assert.ok(ids.includes("dispatch-fallback-illusion"));
  // Critical findings come first!
  assert.equal(findings[0].severity, "critical");
  assert.equal(findings[1].severity, "critical");
});

test("AgentKernelArena boundary shape contract covers all 6 required bug-catching categories", () => {
  const allPass = DEFAULT_BOUNDARY_CASES.map((c) => ({ id: c.id, category: c.category, ok: true }));
  const vOk = validateBoundaryCoverage(allPass);
  assert.equal(vOk.ok, true);
  assert.equal(vOk.missingCategories.length, 0);

  // Missing swa_wrap or failing tok_7 must fail loudly!
  const partial = allPass.filter((r) => r.category !== "swa_wrap").map((r) => (r.id === "tok_7" ? { ...r, ok: false, detail: "mismatch" } : r));
  const vBad = validateBoundaryCoverage(partial, REQUIRED_BOUNDARY_CATEGORIES);
  assert.equal(vBad.ok, false);
  assert.deepEqual(vBad.missingCategories, ["swa_wrap"]);
  assert.equal(vBad.failed[0].id, "tok_7");
});
