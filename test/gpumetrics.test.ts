// Decision (D): amdgpu gpu_metrics v3.0 binary parser & sustained-power / throttle-residency checker (lib/gpumetrics.ts).
//
//   LOOM_DISTRO_TEST=1 node --disable-warning=ExperimentalWarning --test test/gpumetrics.test.ts

import assert from "node:assert/strict";
import { test } from "node:test";
import { GPU_METRICS_V3_0_SIZE, judgePowerSession, parseGpuMetricsV30 } from "../lib/gpumetrics.ts";

function makeV30Buf(o: {
  tempGfxC?: number;
  tempSocC?: number;
  busy?: number;
  dramR?: number;
  dramW?: number;
  sockW?: number;
  apuW?: number;
  gfxW?: number;
  gfxClk?: number;
  maxFreq?: number;
  throttle?: Partial<Record<"prochot" | "spl" | "fppt" | "sppt" | "thmCore" | "thmGfx" | "thmSoc", number>>;
}): Buffer {
  const b = Buffer.alloc(GPU_METRICS_V3_0_SIZE, 0);
  b.writeUInt16LE(GPU_METRICS_V3_0_SIZE, 0);
  b.writeUInt8(3, 2);
  b.writeUInt8(0, 3);
  b.writeUInt16LE(Math.round((o.tempGfxC ?? 55) * 100), 4);
  b.writeUInt16LE(Math.round((o.tempSocC ?? 58) * 100), 6);
  b.writeUInt16LE(o.busy ?? 99, 42);
  b.writeUInt16LE(o.dramR ?? 18000, 94);
  b.writeUInt16LE(o.dramW ?? 4200, 96);
  b.writeBigUInt64LE(123456789n, 104);
  b.writeUInt32LE(Math.round((o.sockW ?? 118.5) * 1000), 112);
  b.writeUInt32LE(Math.round((o.apuW ?? 112.0) * 1000), 120);
  b.writeUInt32LE(Math.round((o.gfxW ?? 94.2) * 1000), 124);
  b.writeUInt16LE(o.gfxClk ?? 2900, 174);
  b.writeUInt16LE(o.maxFreq ?? 2900, 224);
  const t = o.throttle ?? {};
  b.writeUInt32LE(t.prochot ?? 0, 228);
  b.writeUInt32LE(t.spl ?? 100, 232);
  b.writeUInt32LE(t.fppt ?? 200, 236);
  b.writeUInt32LE(t.sppt ?? 300, 240);
  b.writeUInt32LE(t.thmCore ?? 0, 244);
  b.writeUInt32LE(t.thmGfx ?? 10, 248);
  b.writeUInt32LE(t.thmSoc ?? 0, 252);
  b.writeUInt32LE(1_000_000, 256);
  return b;
}

test("parseGpuMetricsV30 decodes Linux gpu_metrics_v3_0 struct accurately and rejects wrong versions", () => {
  const m = parseGpuMetricsV30(makeV30Buf({ tempGfxC: 67.25, sockW: 121.4, gfxClk: 2895, maxFreq: 2900, throttle: { sppt: 777 } }));
  assert.equal(m.formatRevision, 3);
  assert.equal(m.contentRevision, 0);
  assert.equal(m.tempGfxC, 67.25);
  assert.equal(m.socketPowerW, 121.4);
  assert.equal(m.gfxClkMHz, 2895);
  assert.equal(m.throttle.sppt, 777);

  const bad = makeV30Buf({});
  bad.writeUInt8(2, 2);
  assert.throws(() => parseGpuMetricsV30(bad), /unsupported gpu_metrics version v2\.0/);
});

test("judgePowerSession passes with FPPT/SPPT/thm_core info-only and fails only on thm_gfx/thm_soc/PROCHOT or active gfxclk < 97%", () => {
  const before = parseGpuMetricsV30(makeV30Buf({ sockW: 15, busy: 0, gfxClk: 600, throttle: { spl: 100, fppt: 200, sppt: 300, thmCore: 0, thmGfx: 10 } }));
  const duringOk = [
    parseGpuMetricsV30(makeV30Buf({ sockW: 115.6, busy: 99, gfxClk: 2860, tempGfxC: 72 })),
    parseGpuMetricsV30(makeV30Buf({ sockW: 123.6, busy: 99, gfxClk: 2893, tempGfxC: 74 })),
    parseGpuMetricsV30(makeV30Buf({ sockW: 15, busy: 0, gfxClk: 600, tempGfxC: 45 })), // idle sample ignored for active avg
  ];
  // Touching FPPT/SPPT/thm_core at ~120W PPT ceiling is INFO only, NOT a failure!
  const afterPpt = parseGpuMetricsV30(makeV30Buf({ sockW: 20, busy: 0, gfxClk: 600, throttle: { spl: 100, fppt: 2366, sppt: 14880, thmCore: 1, thmGfx: 10 } }));
  const ok = judgePowerSession(before, duringOk, afterPpt);
  assert.equal(ok.ok, true);
  assert.equal(ok.flagged, false);
  assert.equal(ok.activeSamples, 2);
  assert.equal(ok.socketPowerActiveAvgW, 119.6);
  assert.equal(ok.gfxClkActiveAvgMHz, 2876.5);
  assert.ok(ok.info.some((s) => /fppt \+2166 PM_TIMER cycles/.test(s)));
  assert.ok(ok.info.some((s) => /sppt \+14580 PM_TIMER cycles/.test(s)));

  // Thermal GFX throttle OR PROCHOT OR active gfxclk < 97% (2813 MHz) MUST fail!
  const duringLow = [parseGpuMetricsV30(makeV30Buf({ sockW: 85, busy: 99, gfxClk: 2700 }))];
  const afterThm = parseGpuMetricsV30(makeV30Buf({ throttle: { prochot: 5, thmGfx: 12, thmSoc: 3 } }));
  const bad = judgePowerSession(before, duringLow, afterThm);
  assert.equal(bad.ok, false);
  assert.equal(bad.flagged, true);
  assert.ok(bad.reasons.some((r) => /PROCHOT engaged: \+5/.test(r)));
  assert.ok(bad.reasons.some((r) => /GFX thermal throttle engaged: thm_gfx \+2/.test(r)));
  assert.ok(bad.reasons.some((r) => /SoC thermal throttle engaged: thm_soc \+3/.test(r)));
  assert.ok(bad.reasons.some((r) => /gfxclk active avg below 97%/.test(r)));
});
