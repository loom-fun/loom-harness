/**
 * Mandatory 4-Step Candidate Evidence Ladder (User 2026-12-03 Policy):
 * Every Inkling candidate MUST prove all 4 rungs BEFORE receiving a rig3 or DevLab end-to-end A/B GPU slot:
 *   1. LOADS: gfx1151 registration check (loom-compile --target=amdgpu:gfx1151 or local load-only boot, ~20s).
 *   2. PATH TAKEN: HAL dispatch profile proving the changed kernel actually executes at the target context (dispatches > 0).
 *   3. KERNEL MICROBENCH: isolated kernel timing vs A2R5 at matched target shapes (DevLab devlab-kbench or local loom-test).
 *   4. ESTIMATE (AMDAHL): measured kernel speedup x measured kernel time share at that context (from HAL profile),
 *      NOT roofline upper bounds.
 */

export interface LoadCheckEvidence {
  pass: boolean;
  target: string; // e.g. "gfx1151"
  method: "loom-check" | "loom-compile" | "local-load-only-boot";
  programsSha256?: string;
  seconds?: number;
  error?: string;
}

export interface PathTakenEvidence {
  pass: boolean;
  kernelName: string;
  targetContext: string; // e.g. "dec32k", "dec128k", "pf128k", "dec1k"
  dispatchCount: number;
  profileRef: string; // e.g. "bench/longctx_profile_20261203.md" or artifact path
}

export interface KernelMicrobenchEvidence {
  pass: boolean;
  source: "devlab-kbench" | "local-loom-test";
  kernelName: string;
  shapes: string[];
  baseUs: number;
  candUs: number;
  measuredSpeedup?: number; // baseUs / candUs
  artifactRef?: string;
}

export interface AmdahlEstimateEvidence {
  targetContext: string;
  /** Kernel's measured fraction of total step time at targetContext, in percent (0..100]. */
  kernelTimeSharePct: number;
  profileRef: string;
  /** Optional agent-claimed end-to-end gain % (rejected if inflated above Amdahl!). */
  claimedGainPct?: number;
}

export interface CandidateEvidenceLadder {
  loads?: LoadCheckEvidence;
  pathTaken?: PathTakenEvidence;
  kbench?: KernelMicrobenchEvidence;
  amdahl?: AmdahlEstimateEvidence;
}

export interface EvidenceLadderVerdict {
  ok: boolean;
  errors: string[];
  measuredKernelSpeedup?: number;
  amdahlGainPct?: number;
}

/** Exact Amdahl's Law end-to-end speedup percentage: 100 * (1 / ((1 - f) + f / S) - 1). */
export function computeAmdahlGainPct(kernelTimeSharePct: number, kernelSpeedup: number): number {
  const f = kernelTimeSharePct / 100;
  if (!(f > 0 && f <= 1) || !(kernelSpeedup > 0)) return 0;
  const e2eSpeedup = 1 / ((1 - f) + f / kernelSpeedup);
  return Math.round((e2eSpeedup - 1) * 10000) / 100;
}

/**
 * Validate all 4 mandatory rungs of the Candidate Evidence Ladder.
 * Refuses candidates lacking load, path-taken, isolated kernel microbench, or honest Amdahl estimate!
 */
export function validateCandidateEvidenceLadder(
  ev: CandidateEvidenceLadder | undefined | null,
  opts?: { minAmdahlGainPct?: number; maxClaimOverAmdahlPct?: number },
): EvidenceLadderVerdict {
  const minGain = opts?.minAmdahlGainPct ?? 0.5;
  const maxOver = opts?.maxClaimOverAmdahlPct ?? 0.5;
  const errors: string[] = [];

  if (!ev || typeof ev !== "object") {
    return {
      ok: false,
      errors: [
        "EVIDENCE_LADDER_MISSING: manifest lacks required 4-step evidence (loads + pathTaken + kbench + amdahl)",
      ],
    };
  }

  // Rung 1: LOADS (gfx1151 registration)
  if (!ev.loads || ev.loads.pass !== true) {
    errors.push(`EVIDENCE_LADDER_MISSING_LOADS: gfx1151 registration check missing or failed (${ev.loads?.error || "unverified"})`);
  } else if (!/gfx1151/i.test(String(ev.loads.target || ""))) {
    errors.push(`EVIDENCE_LADDER_LOADS_WRONG_TARGET: expected gfx1151 (got "${ev.loads.target}")`);
  }

  // Rung 2: PATH TAKEN (HAL dispatch profile shows kernel actually runs at target context)
  if (!ev.pathTaken || ev.pathTaken.pass !== true) {
    errors.push("EVIDENCE_LADDER_PATH_NOT_TAKEN: missing HAL dispatch profile proving kernel executes at target context");
  } else {
    if (!ev.pathTaken.kernelName?.trim()) errors.push("EVIDENCE_LADDER_PATH_NOT_TAKEN: missing kernelName");
    if (!(typeof ev.pathTaken.dispatchCount === "number" && ev.pathTaken.dispatchCount > 0)) {
      errors.push(`EVIDENCE_LADDER_PATH_NOT_TAKEN: kernel "${ev.pathTaken.kernelName}" had dispatchCount=${ev.pathTaken.dispatchCount} (no-op!)`);
    }
    if (!ev.pathTaken.profileRef?.trim()) errors.push("EVIDENCE_LADDER_PATH_NOT_TAKEN: missing profileRef");
  }

  // Rung 3: KERNEL MICROBENCH (isolated timing vs A2R5 at matched shapes)
  let measuredKernelSpeedup: number | undefined;
  if (!ev.kbench || ev.kbench.pass !== true) {
    errors.push("EVIDENCE_LADDER_MISSING_KBENCH: missing isolated kernel microbenchmark (devlab-kbench or local-loom-test)");
  } else {
    if (!Array.isArray(ev.kbench.shapes) || ev.kbench.shapes.length === 0) {
      errors.push("EVIDENCE_LADDER_MISSING_KBENCH: kbench must list matched target shapes[]");
    }
    if (!(ev.kbench.baseUs > 0 && ev.kbench.candUs > 0)) {
      errors.push(`EVIDENCE_LADDER_MISSING_KBENCH: invalid timings (baseUs=${ev.kbench.baseUs}, candUs=${ev.kbench.candUs})`);
    } else {
      measuredKernelSpeedup = Math.round((ev.kbench.baseUs / ev.kbench.candUs) * 10000) / 10000;
      if (measuredKernelSpeedup <= 1.0) {
        errors.push(`EVIDENCE_LADDER_KBENCH_NO_SPEEDUP: measured kernel speedup ${measuredKernelSpeedup}x <= 1.0x (${ev.kbench.baseUs}us -> ${ev.kbench.candUs}us)`);
      }
    }
  }

  // Rung 4: ESTIMATE (AMDAHL = measured kernel speedup x measured kernel time share)
  let amdahlGainPct: number | undefined;
  if (!ev.amdahl || !(ev.amdahl.kernelTimeSharePct > 0 && ev.amdahl.kernelTimeSharePct <= 100)) {
    errors.push("EVIDENCE_LADDER_MISSING_AMDAHL: missing measured kernelTimeSharePct (0..100] from HAL profile");
  } else if (!ev.amdahl.profileRef?.trim()) {
    errors.push("EVIDENCE_LADDER_MISSING_AMDAHL: missing profileRef for kernelTimeSharePct");
  } else if (measuredKernelSpeedup !== undefined) {
    amdahlGainPct = computeAmdahlGainPct(ev.amdahl.kernelTimeSharePct, measuredKernelSpeedup);
    if (amdahlGainPct < minGain) {
      errors.push(`EVIDENCE_LADDER_AMDAHL_TOO_SMALL: Amdahl e2e estimate +${amdahlGainPct}% < +${minGain}% floor (share=${ev.amdahl.kernelTimeSharePct}%, kernel=${measuredKernelSpeedup}x)`);
    }
    if (typeof ev.amdahl.claimedGainPct === "number" && ev.amdahl.claimedGainPct > amdahlGainPct + maxOver) {
      errors.push(`EVIDENCE_LADDER_AMDAHL_EXCEEDED: claimed +${ev.amdahl.claimedGainPct}% exceeds Amdahl +${amdahlGainPct}% (share=${ev.amdahl.kernelTimeSharePct}%, kernel=${measuredKernelSpeedup}x) — use Amdahl, not roofline upper bounds`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    ...(measuredKernelSpeedup !== undefined ? { measuredKernelSpeedup } : {}),
    ...(amdahlGainPct !== undefined ? { amdahlGainPct } : {}),
  };
}
