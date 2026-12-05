/**
 * Linux amdgpu `gpu_metrics` v3.0 binary parser & sustained-power / throttle-residency verifier (Decision D).
 * Struct layout verified against upstream Linux `drivers/gpu/drm/amd/include/kgd_pp_interface.h` (`struct gpu_metrics_v3_0`, 264 bytes).
 * Self-contained, directly importable by both loom-distro and loom-lite.
 */

export const GPU_METRICS_V3_0_SIZE = 264;

export interface ThrottleResidency {
  prochot: number;
  spl: number;
  fppt: number;
  sppt: number;
  thmCore: number;
  thmGfx: number;
  thmSoc: number;
}

export interface GpuMetricsV30 {
  formatRevision: number;
  contentRevision: number;
  timestampNs: bigint;
  tempGfxC?: number;
  tempSocC?: number;
  tempSkinC?: number;
  gfxBusyPct?: number;
  dramReadsMBs?: number;
  dramWritesMBs?: number;
  socketPowerW?: number;
  apuPowerW?: number;
  gfxPowerW?: number;
  allCorePowerW?: number;
  stapmLimitW?: number;
  currentStapmLimitW?: number;
  gfxClkMHz?: number;
  socClkMHz?: number;
  fClkMHz?: number;
  uClkMHz?: number;
  gfxMaxFreqMHz?: number;
  throttle: ThrottleResidency;
}

/**
 * Unwrap `uint16_t` DRAM bandwidth samples (MB/s, wraps mod 65,536 on Strix Halo SMU14 `gpu_metrics_v3_0`).
 * Adapted from Nathan Wilson (`Nathanw1014/kernel-loop-tools`, `mem/dram-sample.py`, MIT):
 * https://github.com/Nathanw1014/kernel-loop-tools
 *
 * Uses continuous minimum-jump unwrapping across consecutive samples clamped to `[0, maxBwMBs]` (default 260,000 MB/s
 * for Strix Halo LPDDR5X). Returns MB/s values.
 */
export function unwrapDramU16Series(rawMBs: number[], maxBwMBs = 260_000): number[] {
  const MOD = 65_536;
  if (!rawMBs.length) return [];
  const out: number[] = [rawMBs[0]];
  let prev = rawMBs[0];
  for (let i = 1; i < rawMBs.length; i++) {
    const r = rawMBs[i];
    let best = r;
    let bestDist = Infinity;
    for (let k = 0; k * MOD <= maxBwMBs + MOD; k++) {
      const cand = r + k * MOD;
      if (cand > maxBwMBs) break;
      const dist = Math.abs(cand - prev);
      if (dist < bestDist) {
        bestDist = dist;
        best = cand;
      }
    }
    out.push(best);
    prev = best;
  }
  return out;
}

export interface PowerSessionSummary {
  ok: boolean;
  flagged: boolean;
  reasons: string[];
  /** Informational telemetry (FPPT/SPPT/SPL/thm_core PM_TIMER cycles + socket/APU/GFX power) — never fails the session. */
  info: string[];
  samples: number;
  activeSamples: number;
  socketPowerAvgW?: number;
  socketPowerActiveAvgW?: number;
  socketPowerPeakW?: number;
  apuPowerAvgW?: number;
  apuPowerPeakW?: number;
  gfxPowerAvgW?: number;
  gfxPowerPeakW?: number;
  gfxClkAvgMHz?: number;
  gfxClkActiveAvgMHz?: number;
  gfxClkPeakMHz?: number;
  gfxMaxFreqMHz?: number;
  tempGfxPeakC?: number;
  tempSocPeakC?: number;
  dramReadPeakMBs?: number;
  dramWritePeakMBs?: number;
  dramReadUnwrappedPeakGBs?: number;
  dramWriteUnwrappedPeakGBs?: number;
  /** Throttle residency deltas in PM_TIMER cycles (Linux smu14_driver_if_v14_0_0.h). */
  throttleDelta: ThrottleResidency;
}

const u16Opt = (buf: Buffer, off: number): number | undefined => {
  const v = buf.readUInt16LE(off);
  return v === 0xffff ? undefined : v;
};

const u32Opt = (buf: Buffer, off: number): number | undefined => {
  const v = buf.readUInt32LE(off);
  return v === 0xffffffff ? undefined : v;
};

/** Parse raw bytes from `/sys/class/drm/cardN/device/gpu_metrics` (format v3.0, 264 bytes). */
export function parseGpuMetricsV30(buf: Buffer): GpuMetricsV30 {
  if (buf.length < 260) {
    throw new Error(`gpu_metrics buffer too small: ${buf.length} bytes (expected >= 260 for v3.0)`);
  }
  const formatRevision = buf.readUInt8(2);
  const contentRevision = buf.readUInt8(3);
  if (formatRevision !== 3 || contentRevision !== 0) {
    throw new Error(`unsupported gpu_metrics version v${formatRevision}.${contentRevision} (expected v3.0)`);
  }
  const tGfx = u16Opt(buf, 4);
  const tSoc = u16Opt(buf, 6);
  const tSkin = u16Opt(buf, 40);
  const sockMw = u32Opt(buf, 112);
  const apuMw = u32Opt(buf, 120);
  const gfxMw = u32Opt(buf, 124);
  const coreMw = u32Opt(buf, 132);
  const stapmMw = u16Opt(buf, 170);
  const curStapmMw = u16Opt(buf, 172);
  const rd = (off: number) => {
    const v = buf.readUInt32LE(off);
    return v === 0xffffffff ? 0 : v;
  };
  return {
    formatRevision,
    contentRevision,
    timestampNs: buf.readBigUInt64LE(104),
    ...(tGfx !== undefined ? { tempGfxC: Number((tGfx / 100).toFixed(2)) } : {}),
    ...(tSoc !== undefined ? { tempSocC: Number((tSoc / 100).toFixed(2)) } : {}),
    ...(tSkin !== undefined ? { tempSkinC: Number((tSkin / 100).toFixed(2)) } : {}),
    ...(u16Opt(buf, 42) !== undefined ? { gfxBusyPct: u16Opt(buf, 42) } : {}),
    ...(u16Opt(buf, 94) !== undefined ? { dramReadsMBs: u16Opt(buf, 94) } : {}),
    ...(u16Opt(buf, 96) !== undefined ? { dramWritesMBs: u16Opt(buf, 96) } : {}),
    ...(sockMw !== undefined ? { socketPowerW: Number((sockMw / 1000).toFixed(2)) } : {}),
    ...(apuMw !== undefined ? { apuPowerW: Number((apuMw / 1000).toFixed(2)) } : {}),
    ...(gfxMw !== undefined ? { gfxPowerW: Number((gfxMw / 1000).toFixed(2)) } : {}),
    ...(coreMw !== undefined ? { allCorePowerW: Number((coreMw / 1000).toFixed(2)) } : {}),
    ...(stapmMw !== undefined ? { stapmLimitW: Number((stapmMw / 1000).toFixed(2)) } : {}),
    ...(curStapmMw !== undefined ? { currentStapmLimitW: Number((curStapmMw / 1000).toFixed(2)) } : {}),
    ...(u16Opt(buf, 174) !== undefined ? { gfxClkMHz: u16Opt(buf, 174) } : {}),
    ...(u16Opt(buf, 176) !== undefined ? { socClkMHz: u16Opt(buf, 176) } : {}),
    ...(u16Opt(buf, 182) !== undefined ? { fClkMHz: u16Opt(buf, 182) } : {}),
    ...(u16Opt(buf, 186) !== undefined ? { uClkMHz: u16Opt(buf, 186) } : {}),
    ...(u16Opt(buf, 224) !== undefined ? { gfxMaxFreqMHz: u16Opt(buf, 224) } : {}),
    throttle: {
      prochot: rd(228),
      spl: rd(232),
      fppt: rd(236),
      sppt: rd(240),
      thmCore: rd(244),
      thmGfx: rd(248),
      thmSoc: rd(252),
    },
  };
}

/**
 * Evaluate a timed GPU session from `before`, periodic `during` samples, and `after` `gpu_metrics` v3.0 snapshots.
 *
 * FAIL / flag rule (Decision D):
 *   - `thmGfx > 0` or `thmSoc > 0` (GPU/SoC thermal throttling engaged), OR
 *   - `prochot > 0` (PROCHOT engaged), OR
 *   - `gfxClkActiveAvgMHz < expectedMaxGfxClkMHz * minClkRatio` (default `minClkRatio = 0.97`, active = `gfxBusyPct >= 50`).
 *
 * INFO only (recorded in `info` & `throttleDelta` for REPORT, never fails):
 *   - `fppt`, `sppt`, `spl`, `thmCore` residency deltas (units: PM_TIMER cycles per `smu14_driver_if_v14_0_0.h`),
 *   - `socketPower*`, `apuPower*`, `gfxPower*`.
 */
export function judgePowerSession(
  before: GpuMetricsV30,
  during: GpuMetricsV30[],
  after: GpuMetricsV30,
  opts: { expectedMaxGfxClkMHz?: number; minClkRatio?: number; activeBusyPct?: number } = {},
): PowerSessionSummary {
  const all = during.length ? during : [before, after];
  const activeMin = opts.activeBusyPct ?? 50;
  const active = all.filter((m) => (m.gfxBusyPct ?? 0) >= activeMin);
  const avg = (xs: number[]) => (xs.length ? Number((xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)) : undefined);
  const peak = (xs: number[]) => (xs.length ? Number(Math.max(...xs).toFixed(2)) : undefined);
  const nums = (xs: GpuMetricsV30[], fn: (m: GpuMetricsV30) => number | undefined) => xs.map(fn).filter((v): v is number => v !== undefined);

  const delta = (a: number, b: number) => (b >= a ? b - a : b);
  const throttleDelta: ThrottleResidency = {
    prochot: delta(before.throttle.prochot, after.throttle.prochot),
    spl: delta(before.throttle.spl, after.throttle.spl),
    fppt: delta(before.throttle.fppt, after.throttle.fppt),
    sppt: delta(before.throttle.sppt, after.throttle.sppt),
    thmCore: delta(before.throttle.thmCore, after.throttle.thmCore),
    thmGfx: delta(before.throttle.thmGfx, after.throttle.thmGfx),
    thmSoc: delta(before.throttle.thmSoc, after.throttle.thmSoc),
  };

  const reasons: string[] = [];
  const info: string[] = [];
  if (throttleDelta.prochot > 0) reasons.push(`PROCHOT engaged: +${throttleDelta.prochot} PM_TIMER cycles`);
  if (throttleDelta.thmGfx > 0) reasons.push(`GFX thermal throttle engaged: thm_gfx +${throttleDelta.thmGfx} PM_TIMER cycles`);
  if (throttleDelta.thmSoc > 0) reasons.push(`SoC thermal throttle engaged: thm_soc +${throttleDelta.thmSoc} PM_TIMER cycles`);

  if (throttleDelta.fppt > 0) info.push(`fppt +${throttleDelta.fppt} PM_TIMER cycles`);
  if (throttleDelta.sppt > 0) info.push(`sppt +${throttleDelta.sppt} PM_TIMER cycles`);
  if (throttleDelta.spl > 0) info.push(`spl +${throttleDelta.spl} PM_TIMER cycles`);
  if (throttleDelta.thmCore > 0) info.push(`thm_core +${throttleDelta.thmCore} PM_TIMER cycles`);

  const allClks = nums(all, (m) => m.gfxClkMHz);
  const activeClks = nums(active, (m) => m.gfxClkMHz);
  const clkBasis = activeClks.length ? activeClks : allClks;
  const gfxClkActiveAvgMHz = avg(clkBasis);
  const gfxClkPeakMHz = peak(clkBasis);
  const maxFreq = opts.expectedMaxGfxClkMHz ?? after.gfxMaxFreqMHz ?? before.gfxMaxFreqMHz ?? 2900;
  const minRatio = opts.minClkRatio ?? 0.97;
  if (gfxClkActiveAvgMHz !== undefined && maxFreq > 0 && gfxClkActiveAvgMHz < maxFreq * minRatio) {
    reasons.push(
      `gfxclk active avg below ${(minRatio * 100).toFixed(0)}% of max: ${gfxClkActiveAvgMHz} MHz < ${(maxFreq * minRatio).toFixed(1)} MHz (max ${maxFreq} MHz)`,
    );
  }

  const sockAll = nums(all, (m) => m.socketPowerW);
  const sockActive = nums(active, (m) => m.socketPowerW);
  const socketPowerActiveAvgW = avg(sockActive);
  const socketPowerPeakW = peak(sockAll);
  if (socketPowerActiveAvgW !== undefined || socketPowerPeakW !== undefined) {
    info.push(`socket power: ${socketPowerActiveAvgW ?? "n/a"} W active avg / ${socketPowerPeakW ?? "n/a"} W peak`);
  }

  const dramR = nums(all, (m) => m.dramReadsMBs);
  const dramW = nums(all, (m) => m.dramWritesMBs);
  const unwrapR = unwrapDramU16Series(dramR);
  const unwrapW = unwrapDramU16Series(dramW);

  return {
    ok: reasons.length === 0,
    flagged: reasons.length > 0,
    reasons,
    info,
    samples: all.length,
    activeSamples: active.length,
    socketPowerAvgW: avg(sockAll),
    socketPowerActiveAvgW,
    socketPowerPeakW,
    apuPowerAvgW: avg(nums(all, (m) => m.apuPowerW)),
    apuPowerPeakW: peak(nums(all, (m) => m.apuPowerW)),
    gfxPowerAvgW: avg(nums(all, (m) => m.gfxPowerW)),
    gfxPowerPeakW: peak(nums(all, (m) => m.gfxPowerW)),
    gfxClkAvgMHz: avg(allClks),
    gfxClkActiveAvgMHz,
    gfxClkPeakMHz,
    gfxMaxFreqMHz: maxFreq,
    tempGfxPeakC: peak(nums(all, (m) => m.tempGfxC)),
    tempSocPeakC: peak(nums(all, (m) => m.tempSocC)),
    dramReadPeakMBs: peak(dramR),
    dramWritePeakMBs: peak(dramW),
    dramReadUnwrappedPeakGBs: unwrapR.length ? Number((Math.max(...unwrapR) / 1000).toFixed(2)) : undefined,
    dramWriteUnwrappedPeakGBs: unwrapW.length ? Number((Math.max(...unwrapW) / 1000).toFixed(2)) : undefined,
    throttleDelta,
  };
}
