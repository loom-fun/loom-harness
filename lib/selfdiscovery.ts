/**
 * E7: Self-discovery A/B pipeline mode & kept-wins-per-GPU-hour scorecard.
 *
 * Allows comparing `self-discovery` (external leads/scout/research-round injection OFF; E1-E5 ON)
 * against `lead-fed` on the primary efficiency metric: kept wins per GPU-hour on the target box.
 */

import type { LoomConfig } from "./config.ts";

export interface PipelineModeSummary {
  mode: "self-discovery" | "lead-fed";
  externalLeadsOff: boolean;
  externalScoutOff: boolean;
  externalResearchRoundsOff: boolean;
  activeDiscovery: {
    formulationFirst: boolean;
    knobInvention: boolean;
    variantPool: boolean;
    principleCollapse: boolean;
    kSearch: boolean;
  };
}

export function effectivePipelineMode(cfg: LoomConfig): PipelineModeSummary {
  const sd = cfg.selfDiscovery;
  const enabled = Boolean(sd?.enabled);
  return {
    mode: enabled ? "self-discovery" : "lead-fed",
    externalLeadsOff: !cfg.leads.tool && !cfg.leads.announce && cfg.leads.perDelivery === 0,
    externalScoutOff: !cfg.scout.model,
    externalResearchRoundsOff: !cfg.researchRounds.enabled,
    activeDiscovery: {
      formulationFirst: Boolean(sd?.formulationFirst),
      knobInvention: Boolean(sd?.knobInvention),
      variantPool: Boolean(sd?.variantPool),
      principleCollapse: Boolean(sd?.principleCollapse),
      kSearch: Boolean(sd?.kSearch),
    },
  };
}

export interface ArmTrialRow {
  label?: string;
  verdict?: string;
  box?: string;
  primaryDeltaPct?: number;
  stages?: Array<{ name: string; seconds?: number }>;
}

export interface ArmScorecard {
  arm: string;
  /** The box scored, or "all". */
  box: string;
  totalTrials: number;
  keptWins: number;
  gpuHours: number;
  keptWinsPerGpuHour: number;
  cumulativeGainPct: number;
  gainPctPerGpuHour: number;
}

const GPU_STAGES = new Set(["perf", "confirm", "guards", "gate", "profile", "determinism"]);

/** Compute kept wins per GPU-hour for one A/B arm, on `box` when given (rows without a box count everywhere). */
export function scorePipelineArm(arm: string, rows: ArmTrialRow[], opts: { box?: string } = {}): ArmScorecard {
  const matched = opts.box ? rows.filter((r) => !r.box || r.box === opts.box) : rows;
  let keptWins = 0;
  let gpuSeconds = 0;
  let cumulativeGainPct = 0;
  for (const r of matched) {
    const v = (r.verdict ?? "").toLowerCase();
    const kept = v === "better" || v.startsWith("kept");
    if (kept) {
      keptWins++;
      if (typeof r.primaryDeltaPct === "number" && Number.isFinite(r.primaryDeltaPct)) {
        cumulativeGainPct += r.primaryDeltaPct;
      }
    }
    for (const s of r.stages ?? []) {
      if (GPU_STAGES.has(s.name) && typeof s.seconds === "number" && s.seconds > 0) {
        gpuSeconds += s.seconds;
      }
    }
  }
  const gpuHours = Number((gpuSeconds / 3600).toFixed(4));
  return {
    arm,
    box: opts.box ?? "all",
    totalTrials: matched.length,
    keptWins,
    gpuHours,
    keptWinsPerGpuHour: gpuHours > 0 ? Number((keptWins / gpuHours).toFixed(3)) : 0,
    cumulativeGainPct: Number(cumulativeGainPct.toFixed(2)),
    gainPctPerGpuHour: gpuHours > 0 ? Number((cumulativeGainPct / gpuHours).toFixed(3)) : 0,
  };
}

export function comparePipelineArms(selfDiscovery: ArmScorecard, leadFed: ArmScorecard): {
  winner: "self-discovery" | "lead-fed" | "tie";
  deltaWinsPerGpuHour: number;
  summary: string;
} {
  const delta = Number((selfDiscovery.keptWinsPerGpuHour - leadFed.keptWinsPerGpuHour).toFixed(3));
  const winner = delta > 0 ? "self-discovery" : delta < 0 ? "lead-fed" : "tie";
  return {
    winner,
    deltaWinsPerGpuHour: delta,
    summary: `self-discovery: ${selfDiscovery.keptWinsPerGpuHour} kept/GPU-h (${selfDiscovery.keptWins} wins / ${selfDiscovery.gpuHours}h) vs lead-fed: ${leadFed.keptWinsPerGpuHour} kept/GPU-h (${leadFed.keptWins} wins / ${leadFed.gpuHours}h) -> ${winner} (${delta >= 0 ? "+" : ""}${delta})`,
  };
}
