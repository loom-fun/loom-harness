/**
 * E6: Cheap TRY items behind explicit opt-in config flags (`cfg.experimental.*`, all default off).
 *
 * Credits:
 * - PEAK (§3.2, "PEAK: Performance Engineering AI-Assistant via Natural Language Transformations"):
 *   spatial decomposition (edit prologue / mainloop / epilogue one region at a time).
 * - Kerncap (§5.1, Cole Ramos & Keith Lowery, AMD, 2026, https://arxiv.org/abs/2605.03208,
 *   repo `AMDResearch/intellikit`, MIT): Loom-native pinned-input + byte-exact replay fixture contract.
 * - AsmEvo (§1.4, "AsmEvo: Agentic Assembly-Level Optimization of AMD GPU Kernels"): scoped hot-loop
 *   AMDGCN disassembly diff + variance-aware commit gate (delta > max(eps, k * sigma)).
 * - Roofline AI with Compiler Artifacts (§1.7): static regime classification from ISA/IMIX + launch geometry.
 */

export type KernelRegion = "prologue" | "mainloop" | "epilogue";

/** PEAK (§3.2): enforce that a single optimization edit touches at most one spatial kernel region. */
export function checkPeakSingleRegion(regionsTouched: KernelRegion[]): { ok: boolean; regions: KernelRegion[]; detail: string } {
  const uniq = [...new Set(regionsTouched)];
  const ok = uniq.length <= 1;
  return {
    ok,
    regions: uniq,
    detail: ok
      ? `single-region edit (${uniq[0] ?? "none"})`
      : `entangled multi-region edit (${uniq.join(" + ")}): split into separate prologue / mainloop / epilogue edits (PEAK §3.2)`,
  };
}

/** Kerncap (§5.1) Loom-native cold-cache capture/replay fixture manifest (no HSA LD_PRELOAD). */
export interface KerncapFixture {
  kernel: string;
  grid: [number, number, number];
  block: [number, number, number];
  coldCacheFlush: boolean;
  inputSha256: string;
  routingTableSha256?: string;
  expectedOutputSha256: string;
}

export function validateKerncapReplay(
  fixture: KerncapFixture,
  actualOutputSha256: string,
): { ok: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!fixture.kernel.trim()) reasons.push("missing kernel name");
  if (!fixture.coldCacheFlush) reasons.push("fixture must flush cache between runs (coldCacheFlush=true)");
  if (!fixture.inputSha256.trim()) reasons.push("missing pinned inputSha256");
  if (actualOutputSha256 !== fixture.expectedOutputSha256) {
    reasons.push(`byte-exact replay mismatch: expected ${fixture.expectedOutputSha256.slice(0, 12)}, got ${actualOutputSha256.slice(0, 12)}`);
  }
  return { ok: reasons.length === 0, reasons };
}

/** AsmEvo (§1.4) scoped hot-loop AMDGCN disassembly counter diff (read-only analysis; never patches HSACO). */
export interface AsmLoopCounts {
  waitcnt: number;
  vMov: number;
  wmma: number;
  scratchSpill: number;
  globalLoad: number;
  dsRead: number;
}

export function countHotLoopAsm(asmText: string): AsmLoopCounts {
  const lines = asmText.split("\n").map((l) => l.trim().toLowerCase());
  const count = (re: RegExp) => lines.filter((l) => re.test(l)).length;
  return {
    waitcnt: count(/^s_waitcnt\b/),
    vMov: count(/^v_mov_/),
    wmma: count(/^v_wmma_/),
    scratchSpill: count(/^scratch_(load|store)_/),
    globalLoad: count(/^(global|buffer)_load_/),
    dsRead: count(/^ds_read_/),
  };
}

export function diffHotLoopAsm(beforeAsm: string, afterAsm: string): { before: AsmLoopCounts; after: AsmLoopCounts; delta: AsmLoopCounts } {
  const before = countHotLoopAsm(beforeAsm);
  const after = countHotLoopAsm(afterAsm);
  return {
    before,
    after,
    delta: {
      waitcnt: after.waitcnt - before.waitcnt,
      vMov: after.vMov - before.vMov,
      wmma: after.wmma - before.wmma,
      scratchSpill: after.scratchSpill - before.scratchSpill,
      globalLoad: after.globalLoad - before.globalLoad,
      dsRead: after.dsRead - before.dsRead,
    },
  };
}

/** AsmEvo (§1.4) variance-aware commit gate: accept only when gain exceeds both epsPct and kSigma * sdPct. */
export function asmevoVarianceGate(opts: { deltaPct: number; sdPct: number; epsPct?: number; kSigma?: number }): {
  pass: boolean;
  thresholdPct: number;
  reason: string;
} {
  const eps = opts.epsPct ?? 0.5;
  const k = opts.kSigma ?? 2.0;
  const thresholdPct = Number(Math.max(eps, k * Math.max(0, opts.sdPct)).toFixed(3));
  const pass = opts.deltaPct > thresholdPct;
  return {
    pass,
    thresholdPct,
    reason: pass
      ? `pass: +${opts.deltaPct.toFixed(2)}% > max(${eps}%, ${k}*${opts.sdPct.toFixed(2)}%) = ${thresholdPct}%`
      : `hold: ${opts.deltaPct.toFixed(2)}% <= ${thresholdPct}%`,
  };
}

/** Roofline AI with Compiler Artifacts (§1.7): static regime classification from ISA/IMIX + launch geometry. */
export type RooflineRegime = "bandwidth" | "compute" | "near-ridge";

export function classifyKernelRegime(opts: {
  flops: number;
  globalBytes: number;
  ridgeFlopsPerByte?: number;
  nearRidgeBand?: number;
}): { regime: RooflineRegime; arithmeticIntensity: number; ratioToRidge: number } {
  // Strix Halo gfx1151 default ridge: ~43.8 TF/s / 245 GB/s ~= 179 FLOP/byte
  const ridge = opts.ridgeFlopsPerByte ?? 179;
  const band = opts.nearRidgeBand ?? 0.25;
  const ai = opts.globalBytes > 0 ? opts.flops / opts.globalBytes : Infinity;
  const ratio = ai / ridge;
  const regime: RooflineRegime =
    ratio < 1 - band ? "bandwidth" : ratio > 1 + band ? "compute" : "near-ridge";
  return {
    regime,
    arithmeticIntensity: Number.isFinite(ai) ? Number(ai.toFixed(2)) : Infinity,
    ratioToRidge: Number.isFinite(ratio) ? Number(ratio.toFixed(3)) : Infinity,
  };
}
