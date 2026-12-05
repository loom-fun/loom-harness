import test from "node:test";
import assert from "node:assert/strict";
import {
  computeAmdahlGainPct,
  validateCandidateEvidenceLadder,
  type CandidateEvidenceLadder,
} from "../lib/evidenceladder.ts";

const GOOD_EV: CandidateEvidenceLadder = {
  loads: { pass: true, target: "gfx1151", method: "local-load-only-boot", programsSha256: "abc123", seconds: 18.4 },
  pathTaken: {
    pass: true,
    kernelName: "g_ink_attention_flash2_far",
    targetContext: "pf128k",
    dispatchCount: 32,
    profileRef: "bench/longctx_profile_20261203.md",
  },
  kbench: {
    pass: true,
    source: "devlab-kbench",
    kernelName: "g_ink_attention_flash2_far",
    shapes: ["seq=131072,heads=32,d=128"],
    baseUs: 420.0,
    candUs: 320.0, // 1.3125x kernel speedup
  },
  amdahl: {
    targetContext: "pf128k",
    kernelTimeSharePct: 35.0, // 35% of total step time -> Amdahl e2e = +9.09%
    profileRef: "bench/longctx_profile_20261203.md",
    claimedGainPct: 9.0,
  },
};

test("evidenceladder: enforces all 4 rungs (loads, pathTaken, kbench, Amdahl estimate); catches AMDGPU/052, no-ops, and roofline inflation", () => {
  // Exact Amdahl math check: f=0.35, S=1.3125 -> 1 / (0.65 + 0.35/1.3125) - 1 = +9.09%
  assert.equal(computeAmdahlGainPct(35.0, 1.3125), 9.09);

  // 1. Valid 4-rung evidence -> PASS
  const ok = validateCandidateEvidenceLadder(GOOD_EV);
  assert.equal(ok.ok, true, ok.errors.join("; "));
  assert.equal(ok.measuredKernelSpeedup, 1.3125);
  assert.equal(ok.amdahlGainPct, 9.09);

  // 2. Failed gfx1151 load (AMDGPU/052) -> REFUSED
  const badLoad = validateCandidateEvidenceLadder({
    ...GOOD_EV,
    loads: { pass: false, target: "gfx1151", method: "local-load-only-boot", error: "AMDGPU/052: VGPR=250 admits 5 waves" },
  });
  assert.equal(badLoad.ok, false);
  assert.ok(badLoad.errors.some((e) => e.includes("EVIDENCE_LADDER_MISSING_LOADS") && e.includes("AMDGPU/052")));

  // 3. No-op kernel (dispatchCount === 0, like a5r9-q8) -> REFUSED
  const badNoop = validateCandidateEvidenceLadder({
    ...GOOD_EV,
    pathTaken: { ...GOOD_EV.pathTaken!, dispatchCount: 0 },
  });
  assert.equal(badNoop.ok, false);
  assert.ok(badNoop.errors.some((e) => e.includes("EVIDENCE_LADDER_PATH_NOT_TAKEN")));

  // 4. Missing or slower kbench -> REFUSED
  const badKbench = validateCandidateEvidenceLadder({
    ...GOOD_EV,
    kbench: { ...GOOD_EV.kbench!, baseUs: 300, candUs: 310 },
  });
  assert.equal(badKbench.ok, false);
  assert.ok(badKbench.errors.some((e) => e.includes("EVIDENCE_LADDER_KBENCH_NO_SPEEDUP")));

  // 5. Roofline upper-bound claim (+25% when Amdahl is +9.09%) -> REFUSED
  const badRoofline = validateCandidateEvidenceLadder({
    ...GOOD_EV,
    amdahl: { ...GOOD_EV.amdahl!, claimedGainPct: 25.0 },
  });
  assert.equal(badRoofline.ok, false);
  assert.ok(badRoofline.errors.some((e) => e.includes("EVIDENCE_LADDER_AMDAHL_EXCEEDED")));
});
