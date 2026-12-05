/**
 * Statistical noise-control, 3x MAD outlier filtering, runner telemetry degradation check,
 * 8-runner A/A calibration table builder, and standing 1-in-10 A/A control scheduling
 * for the DevLab overnight campaign.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Per-model absolute decode floor (tok/s): any session below floor triggers DEGRADED_RUNNER! */
export const MODEL_DECODE_FLOOR_TPS: Record<string, Record<string, number>> = {
  inkling2: { decode: 40.0, decode_2k: 28.0, decode_32k: 25.0 },
  qwen38:   { decode: 25.0, decode_2k: 18.0, decode_32k: 14.0 },
  default:  { decode: 25.0, decode_2k: 18.0, decode_32k: 14.0 },
};

export const DEFAULT_RUNNER_HEALTH_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "runner_health.json",
);

export interface RunnerHealthEntry {
  runner: string;
  okJobs: number;
  degradedJobs: number;
  score: number; // okJobs / (okJobs + degradedJobs), 0..1
  quarantinedForTimedUntil?: string; // ISO timestamp (8h overnight; correctness/gates jobs STILL allowed!)
  lastReason?: string;
  updatedAt: string;
}

export interface RunnerHealthStore {
  version: 1;
  runners: Record<string, RunnerHealthEntry>;
}

/**
 * Runner-health collapse gate:
 * If ANY session's decode (or decode_2k/decode_32k) is < 50% of the job's median OR below the
 * model/metric absolute floor, flag DEGRADED_RUNNER (INFRA_ERROR, re-queue on another runner, NEVER a verdict!).
 */
export function checkRunnerDecodeCollapse(
  sessionsByMetric: Record<string, number[]>,
  lane: string = "inkling2",
): { degraded: boolean; code?: "DEGRADED_RUNNER"; reasons: string[] } {
  const floors = MODEL_DECODE_FLOOR_TPS[lane] ?? MODEL_DECODE_FLOOR_TPS.default;
  const reasons: string[] = [];
  for (const mk of ["decode", "decode_2k", "decode_32k"] as const) {
    const vals = (sessionsByMetric[mk] || []).filter((v) => typeof v === "number" && Number.isFinite(v) && v > 0);
    if (vals.length === 0) continue;
    const med = median(vals);
    const floor = floors[mk] ?? 20.0;
    for (const v of vals) {
      if (vals.length >= 2 && v < 0.5 * med) {
        reasons.push(`${mk} session collapsed to ${v.toFixed(1)} tok/s (< 50% of job median ${med.toFixed(1)} tok/s)`);
      } else if (v < floor) {
        reasons.push(`${mk} session ${v.toFixed(1)} tok/s < absolute floor ${floor.toFixed(1)} tok/s (${lane})`);
      }
    }
  }
  return reasons.length > 0 ? { degraded: true, code: "DEGRADED_RUNNER", reasons } : { degraded: false, reasons: [] };
}

export function loadRunnerHealth(healthPath = DEFAULT_RUNNER_HEALTH_PATH): RunnerHealthStore {
  if (!fs.existsSync(healthPath)) return { version: 1, runners: {} };
  try {
    const d = JSON.parse(fs.readFileSync(healthPath, "utf-8"));
    if (d && typeof d.runners === "object") return { version: 1, runners: d.runners };
  } catch {}
  return { version: 1, runners: {} };
}

export function saveRunnerHealth(store: RunnerHealthStore, healthPath = DEFAULT_RUNNER_HEALTH_PATH): void {
  fs.mkdirSync(path.dirname(healthPath), { recursive: true });
  const tmp = `${healthPath}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n");
  fs.renameSync(tmp, healthPath);
}

/** Record timed-job runner outcome; any DEGRADED_RUNNER collapse quarantines the runner for timed jobs for 8h (overnight). */
export function recordRunnerOutcome(
  runner: string,
  ok: boolean,
  opts?: { reason?: string; quarantineHours?: number; nowMs?: number; healthPath?: string },
): RunnerHealthEntry {
  const healthPath = opts?.healthPath ?? DEFAULT_RUNNER_HEALTH_PATH;
  const nowMs = opts?.nowMs ?? Date.now();
  const store = loadRunnerHealth(healthPath);
  const cur: RunnerHealthEntry = store.runners[runner] ?? {
    runner, okJobs: 0, degradedJobs: 0, score: 1.0, updatedAt: new Date(nowMs).toISOString(),
  };
  if (ok) cur.okJobs += 1;
  else cur.degradedJobs += 1;
  const tot = cur.okJobs + cur.degradedJobs;
  cur.score = tot > 0 ? Math.round((cur.okJobs / tot) * 1000) / 1000 : 1.0;
  cur.updatedAt = new Date(nowMs).toISOString();
  if (!ok) {
    const qh = opts?.quarantineHours ?? 8;
    cur.quarantinedForTimedUntil = new Date(nowMs + qh * 3600_000).toISOString();
    cur.lastReason = opts?.reason || "DEGRADED_RUNNER";
  }
  store.runners[runner] = cur;
  saveRunnerHealth(store, healthPath);
  return cur;
}

/** Return runners currently quarantined from timed ABBA jobs (correctness/gates/profile jobs may still use them!). */
export function getQuarantinedTimedRunners(
  nowMs = Date.now(),
  healthPath = DEFAULT_RUNNER_HEALTH_PATH,
): string[] {
  const store = loadRunnerHealth(healthPath);
  return Object.values(store.runners)
    .filter((r) => r.quarantinedForTimedUntil && Date.parse(r.quarantinedForTimedUntil) > nowMs)
    .map((r) => r.runner)
    .sort();
}

export interface MadFilterResult {
  kept: number[];
  dropped: Array<{ index: number; value: number; median: number; mad: number; score: number }>;
  median: number;
  mad: number;
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

/**
 * Drop sessions beyond `k * MAD` (default k=3, consistency factor 1.4826 for Gaussian equivalence;
 * minimum MAD floor of 0.25% of median prevents dropping normal 0.1% ticks when 3+ samples are nearly identical).
 * Never drops when n < 3. Logs every dropped outlier.
 */
export function filterOutliers3Mad(values: number[], k = 3): MadFilterResult {
  if (values.length < 3) {
    return { kept: [...values], dropped: [], median: values.length ? median(values) : 0, mad: 0 };
  }
  const med = median(values);
  const absDevs = values.map((v) => Math.abs(v - med));
  const rawMad = median(absDevs);
  // 1.4826 scales MAD to std-dev; floor at 0.25% of median so near-identical runs don't trigger false drops
  const scale = Math.max(1.4826 * rawMad, Math.abs(med) * 0.0025, 1e-9);
  const kept: number[] = [];
  const dropped: MadFilterResult["dropped"] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    const score = Math.abs(v - med) / scale;
    if (score > k) {
      dropped.push({
        index: i,
        value: v,
        median: Math.round(med * 1000) / 1000,
        mad: Math.round(rawMad * 1000) / 1000,
        score: Math.round(score * 100) / 100,
      });
    } else {
      kept.push(v);
    }
  }
  // Safety: never return empty array
  if (kept.length === 0) {
    return { kept: [...values], dropped: [], median: med, mad: rawMad };
  }
  return { kept, dropped, median: med, mad: rawMad };
}

export interface RunnerTelemetrySample {
  powerW?: number;
  sclkMhz?: number;
  mclkMhz?: number;
  tempEdgeC?: number;
  tempJunctionC?: number;
  throttleCount?: number;
}

/**
 * Mark a job/session DEGRADED if throttle counters incremented OR socket power differs > 5% from job median.
 */
export function checkTelemetryDegraded(
  samples: RunnerTelemetrySample[],
  opts?: { maxPowerDriftPct?: number },
): {
  degraded: boolean;
  medianPowerW: number | null;
  maxPowerDriftPct: number;
  throttleDelta: number;
  reasons: string[];
} {
  const maxDrift = opts?.maxPowerDriftPct ?? 5.0;
  const reasons: string[] = [];
  const powers = samples.map((s) => s.powerW).filter((v): v is number => typeof v === "number" && v > 0);
  const throttles = samples.map((s) => s.throttleCount).filter((v): v is number => typeof v === "number" && v >= 0);

  let medianPowerW: number | null = null;
  let observedMaxDrift = 0;
  if (powers.length >= 2) {
    medianPowerW = Math.round(median(powers) * 100) / 100;
    for (const w of powers) {
      const drift = Math.abs((w - medianPowerW) / medianPowerW) * 100;
      if (drift > observedMaxDrift) observedMaxDrift = drift;
    }
    observedMaxDrift = Math.round(observedMaxDrift * 100) / 100;
    if (observedMaxDrift > maxDrift) {
      reasons.push(`power drift ${observedMaxDrift}% > ${maxDrift}% (median ${medianPowerW} W)`);
    }
  } else if (powers.length === 1) {
    medianPowerW = Math.round(powers[0] * 100) / 100;
  }

  const throttleDelta = throttles.length >= 2 ? throttles[throttles.length - 1] - throttles[0] : 0;
  if (throttleDelta > 0) {
    reasons.push(`throttle counter incremented by +${throttleDelta}`);
  }

  return {
    degraded: reasons.length > 0,
    medianPowerW,
    maxPowerDriftPct: observedMaxDrift,
    throttleDelta,
    reasons,
  };
}

export interface AaJobInput {
  runner: string;
  /** Per-metric raw session arrays for fun and staging sides (same 40-char SHA!) */
  funSessions: Record<string, number[]>;
  stagingSessions: Record<string, number[]>;
  degraded?: boolean;
}

export interface AaMetricCalibration {
  jobs: number;
  runners: number;
  p95AbsDeltaPct: number;
  maxAbsDeltaPct: number;
  outlierRatePct: number;
  runnerSpreadPct: number;
  /** Recommended screen regression/gain noise band derived from empirical p95 |delta| (floor 0.5%). */
  recommendedBandPct: number;
}

/**
 * Aggregate multi-runner A/A calibration jobs into per-metric p95 |delta|, session outlier rate,
 * runner-to-runner spread, and empirical screen noise bands.
 */
export function computeAaCalibrationTable(jobs: AaJobInput[]): {
  totalJobs: number;
  validJobs: number;
  degradedJobs: number;
  runners: string[];
  metrics: Record<string, AaMetricCalibration>;
  recommendedBandsPct: Record<string, number>;
} {
  const valid = jobs.filter((j) => !j.degraded);
  const allMetrics = new Set<string>();
  for (const j of valid) {
    for (const k of Object.keys(j.funSessions)) allMetrics.add(k);
  }

  const metrics: Record<string, AaMetricCalibration> = {};
  const recommendedBandsPct: Record<string, number> = {};

  for (const mk of [...allMetrics].sort()) {
    const absDeltas: number[] = [];
    const runnerMedians: number[] = [];
    let totalSessions = 0;
    let totalDropped = 0;
    const runnersSeen = new Set<string>();

    for (const j of valid) {
      const fRaw = j.funSessions[mk] || [];
      const sRaw = j.stagingSessions[mk] || [];
      if (!fRaw.length || !sRaw.length) continue;
      runnersSeen.add(j.runner);
      const ff = filterOutliers3Mad(fRaw);
      const sf = filterOutliers3Mad(sRaw);
      totalSessions += fRaw.length + sRaw.length;
      totalDropped += ff.dropped.length + sf.dropped.length;
      const fm = median(ff.kept);
      const sm = median(sf.kept);
      if (fm > 0) {
        absDeltas.push(Math.abs(((sm - fm) / fm) * 100));
        runnerMedians.push((fm + sm) / 2);
      }
    }
    if (!absDeltas.length) continue;
    const sorted = [...absDeltas].sort((a, b) => a - b);
    const p95Idx = Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1);
    const p95 = Math.round(sorted[p95Idx] * 100) / 100;
    const mx = Math.round(sorted[sorted.length - 1] * 100) / 100;
    const outRate = totalSessions > 0 ? Math.round((totalDropped / totalSessions) * 10000) / 100 : 0;
    let spread = 0;
    if (runnerMedians.length >= 2) {
      const rMed = median(runnerMedians);
      const rMin = Math.min(...runnerMedians);
      const rMax = Math.max(...runnerMedians);
      spread = rMed > 0 ? Math.round(((rMax - rMin) / rMed) * 10000) / 100 : 0;
    }
    const band = Math.max(0.5, Math.round(Math.max(mx * 1.5, p95 * 1.5, 0.5) * 100) / 100);
    metrics[mk] = {
      jobs: absDeltas.length,
      runners: runnersSeen.size,
      p95AbsDeltaPct: p95,
      maxAbsDeltaPct: mx,
      outlierRatePct: outRate,
      runnerSpreadPct: spread,
      recommendedBandPct: band,
    };
    recommendedBandsPct[mk] = band;
  }

  return {
    totalJobs: jobs.length,
    validJobs: valid.length,
    degradedJobs: jobs.length - valid.length,
    runners: [...new Set(valid.map((j) => j.runner))].sort(),
    metrics,
    recommendedBandsPct,
  };
}

/** Standing control rule: 1 in every `everyN` (default 10) timed DevLab jobs is a base-vs-base A/A. */
export function shouldInjectStandingAa(timedJobsDispatchedSoFar: number, everyN = 10): boolean {
  if (everyN <= 0 || timedJobsDispatchedSoFar <= 0) return false;
  return timedJobsDispatchedSoFar % everyN === 0;
}

/** Load persisted calibrated A/A regression bands if available (overrides single-runner defaults). */
export function loadCalibratedBands(calibPath: string): Record<string, number> | null {
  if (!fs.existsSync(calibPath)) return null;
  try {
    const d = JSON.parse(fs.readFileSync(calibPath, "utf-8"));
    return d?.recommendedBandsPct && typeof d.recommendedBandsPct === "object" ? d.recommendedBandsPct : null;
  } catch {
    return null;
  }
}
