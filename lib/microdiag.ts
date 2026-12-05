/**
 * Deterministic 5-tuple micro-diagnostic rules (trigger -> severity -> rootCause -> nextEdit).
 *
 * Credits:
 * - KernelPro (§1.1, "Optimizing CUDA like a Human: Micro-Profiling Tools as Expert Surrogates"): structured
 *   micro-diagnostic rules over profiler/compiler signals outperformed raw profiler dumps (4.00x vs 1.77x).
 * - Atrex-Bench (§5.3, Lingyun Yang et al., Alibaba ATREX Team, arXiv:2607.14541, Apache-2.0): exact-symbol +
 *   non-trivial device-time dispatch check catching "correctness/dispatch illusion" where a fallback did the work.
 *
 * Self-contained, directly importable by both loom-distro and loom-lite.
 */

export type DiagSeverity = "critical" | "high" | "medium" | "info";

export interface MicroDiagFinding {
  id: string;
  trigger: string;
  severity: DiagSeverity;
  rootCause: string;
  nextEdit: string;
}

export interface KernelDeltaSignal {
  kernel: string;
  vgprBefore?: number;
  vgprAfter?: number;
  wavesBefore?: number;
  wavesAfter?: number;
  spillBytesBefore?: number;
  spillBytesAfter?: number;
  drainsBefore?: number;
  drainsAfter?: number;
  wmmaCount?: number;
  valuCount?: number;
}

export interface ProfileDispatchShare {
  kernel: string;
  sharePct: number;
  calls?: number;
}

export interface TrialDiagnosticSignals {
  kernels?: KernelDeltaSignal[];
  declaredKernels?: string[];
  dispatches?: ProfileDispatchShare[];
  minDispatchSharePct?: number;
  gpuBusyPct?: number;
  achievedDramGBs?: number;
  peakDramGBs?: number;
  powerFlaggedReasons?: string[];
}

const SEV_RANK: Record<DiagSeverity, number> = { critical: 0, high: 1, medium: 2, info: 3 };

/**
 * Evaluate structured micro-diagnostic rules over compile-report deltas, HAL dispatch shares, timeline busy%,
 * achieved DRAM bandwidth, and power/throttle telemetry. Returns findings sorted highest-severity first.
 */
export function diagnoseTrialSignals(s: TrialDiagnosticSignals): MicroDiagFinding[] {
  const out: MicroDiagFinding[] = [];

  if (s.powerFlaggedReasons?.length) {
    out.push({
      id: "power-thermal-throttle",
      trigger: s.powerFlaggedReasons.join("; "),
      severity: "critical",
      rootCause: "GPU thermal throttling, PROCHOT, or sustained active gfxclk below 97% of max corrupted timing.",
      nextEdit: "Do not trust this perf delta; wait for cooldown / check box power state and re-measure on quiet rig3.",
    });
  }

  for (const k of s.kernels ?? []) {
    if ((k.spillBytesAfter ?? 0) > (k.spillBytesBefore ?? 0)) {
      out.push({
        id: "register-spill",
        trigger: `${k.kernel}: scratch spill ${k.spillBytesBefore ?? 0}B -> ${k.spillBytesAfter}B`,
        severity: "critical",
        rootCause: "Live register pressure exceeded architectural VGPR limit, spilling to scratch memory.",
        nextEdit: `Reduce accumulator tile or shorten live ranges in ${k.kernel} (keep VGPR <= budget, 0 scratch spill).`,
      });
    }
    if (k.wavesBefore !== undefined && k.wavesAfter !== undefined && k.wavesAfter < k.wavesBefore) {
      out.push({
        id: "vgpr-occ-cliff",
        trigger: `${k.kernel}: occupancy ${k.wavesBefore} -> ${k.wavesAfter} waves/SIMD (VGPR ${k.vgprBefore ?? "?"} -> ${k.vgprAfter ?? "?"})`,
        severity: "high",
        rootCause: "VGPR count crossed an RDNA 3.5 allocation granularity cliff, cutting active waves per SIMD.",
        nextEdit: `Trim VGPRs in ${k.kernel} back under the previous occupancy tier before testing latency edits.`,
      });
    }
    if (k.drainsBefore !== undefined && k.drainsAfter !== undefined && k.drainsAfter - k.drainsBefore >= 4) {
      out.push({
        id: "wait-drain-regression",
        trigger: `${k.kernel}: wait drains ${k.drainsBefore} -> ${k.drainsAfter} (+${k.drainsAfter - k.drainsBefore})`,
        severity: "medium",
        rootCause: "Compiler inserted additional s_waitcnt drains, exposing global/LDS memory latency.",
        nextEdit: `Inspect wait dependencies in ${k.kernel} (ROCprofGUI waits.rs / disasm) and separate load issue from first use.`,
      });
    }
    if (k.wmmaCount && k.wmmaCount > 0 && k.valuCount !== undefined) {
      const valuPerWmma = k.valuCount / k.wmmaCount;
      if (valuPerWmma <= 2.6) {
        out.push({
          id: "wmma-saturation",
          trigger: `${k.kernel}: ${valuPerWmma.toFixed(2)} VALU/WMMA (${k.wmmaCount} WMMA ops)`,
          severity: "medium",
          rootCause: "Kernel is near the gfx1151 WMMA-issue ceiling (WMMA locks the VALU pipe); micro-tweaking VALU has minimal headroom.",
          nextEdit: `Stop VALU/swizzle micro-tweaks on ${k.kernel}; pivot to algorithmic work reduction, empty-tile skipping, or cross-kernel fusion.`,
        });
      }
    }
  }

  if (s.achievedDramGBs !== undefined && s.peakDramGBs && s.peakDramGBs > 0) {
    const pct = (s.achievedDramGBs / s.peakDramGBs) * 100;
    if (pct >= 85) {
      out.push({
        id: "dram-bandwidth-ceiling",
        trigger: `achieved DRAM ${s.achievedDramGBs.toFixed(1)} / ${s.peakDramGBs.toFixed(1)} GB/s (${pct.toFixed(1)}%)`,
        severity: "high",
        rootCause: "Workload is saturated at the Strix Halo LPDDR5X DRAM bandwidth ceiling.",
        nextEdit: "Stop compute-side micro-tweaks; reduce bytes moved via MALL residency fusion, sparsity/skipping, or higher speculative acceptance.",
      });
    }
  }

  if (s.gpuBusyPct !== undefined && s.gpuBusyPct < 85) {
    out.push({
      id: "host-launch-gap",
      trigger: `timeline GPU busy ${s.gpuBusyPct.toFixed(1)}% (< 85%)`,
      severity: "high",
      rootCause: "Host launch latency, command-buffer sync, or small-grid launch overhead is starving the GPU.",
      nextEdit: "Fuse small sequential dispatches or remove unnecessary host barriers rather than micro-optimizing big GEMMs.",
    });
  }

  // Atrex-Bench (§5.3) strict dispatch-share check: catch exact-symbol missing or trivial fallback share.
  if (s.declaredKernels?.length && s.dispatches?.length) {
    const minShare = s.minDispatchSharePct ?? 0.5;
    const byExact = new Map(s.dispatches.map((d) => [d.kernel, d]));
    for (const dk of s.declaredKernels) {
      const hit = byExact.get(dk);
      if (!hit) {
        out.push({
          id: "dispatch-fallback-illusion",
          trigger: `declared kernel '${dk}' had 0 exact dispatches in profile`,
          severity: "high",
          rootCause: "Target kernel was never dispatched on the profiled workload (a fallback path or different shape bucket ran).",
          nextEdit: `Verify dispatch predicate / shape threshold for '${dk}' and ensure the benchmark focus exercises it.`,
        });
      } else if (hit.sharePct < minShare) {
        out.push({
          id: "dispatch-fallback-illusion",
          trigger: `declared kernel '${dk}' took only ${hit.sharePct.toFixed(2)}% of GPU time (< ${minShare}%)`,
          severity: "medium",
          rootCause: "Target kernel represents a negligible share of measured GPU time on this focus.",
          nextEdit: `Switch to the focus where '${dk}' dominates GPU time, or verify a fallback is not absorbing the main work.`,
        });
      }
    }
  }

  return out.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity]);
}
