/**
 * Per-device A/A calibration: how small a change this machine can actually resolve.
 *
 * The champion is measured against itself over N interleaved pairs (no build). For each metric the pair-to-pair
 * spread of the log ratio gives the half-width of the 95% interval a trial would get at each look (3, 6, 10 pairs).
 * Trials then use max(configured floor, calibrated half-width at the last look) as that metric's noise floor, so a
 * machine that cannot resolve 1% says "noise" instead of escalating to 10 pairs and giving up.
 *
 * Found on the Windows Strix Halo lab machine: an identical build measured -0.01% prose decode, but 10 pairs could
 * only resolve +/-1.7%, below the configured 1% floor, so the trial ran 479 s of benchmarks to say "inconclusive".
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { type MeasureDeps, type Round, outlierRounds, runRounds, usableRounds } from "./measure.ts";
import { tQuantile } from "./stats.ts";

export interface MetricCalibration {
  /** Standard deviation of the per-pair log ratio. */
  sdLog: number;
  /** Mean of the per-pair log ratio, in percent: an A/A should be near zero; a large value means a biased setup. */
  meanPct: number;
  /** 95% half-width, in percent, a trial would get with this many pairs. */
  halfWidthPct: Record<string, number>;
}

export interface Calibration {
  device: string;
  at: string;
  pairs: number;
  /** Wall time of one perf run, seconds (what each additional pair costs, twice). */
  perfSeconds?: number;
  metrics: Record<string, MetricCalibration>;
  /** The raw rounds (every metric, start temperatures and times), to find what made a calibration noisy. */
  rounds?: Round[];
  /** Rounds measured again after an outlier run (the originals). */
  replaced?: Round[];
  /** Measured with both servers resident (measure.warm). A trial measured the other way says so. */
  warm?: boolean;
}

/** The machine a calibration belongs to: host, OS and SDK. A different SDK or OS means calibrating again. */
export function deviceKey(sdk: string | undefined, host = os.hostname(), platform = process.platform): string {
  return `${host}|${platform}|sdk=${sdk ?? "?"}`;
}

const pct = (x: number) => (Math.exp(x) - 1) * 100;

/** Pure: a calibration from A/A rounds. */
export function computeCalibration(rounds: Round[], looks: number[], device: string, at: string, armDiffC: number): Calibration {
  const { used } = usableRounds(rounds, armDiffC);
  const keys = new Set<string>();
  for (const r of used) for (const k of Object.keys(r.trial)) if (k in r.champ) keys.add(k);
  const metrics: Record<string, MetricCalibration> = {};
  for (const k of keys) {
    const logs = used.filter((r) => r.champ[k] > 0 && r.trial[k] > 0).map((r) => Math.log(r.trial[k] / r.champ[k]));
    if (logs.length < 3) continue;
    const m = logs.reduce((a, b) => a + b, 0) / logs.length;
    const sd = Math.sqrt(logs.reduce((a, x) => a + (x - m) ** 2, 0) / (logs.length - 1));
    const halfWidthPct: Record<string, number> = {};
    for (const n of looks) halfWidthPct[String(n)] = pct(tQuantile(0.975, n - 1) * (sd / Math.sqrt(n)));
    metrics[k] = { sdLog: sd, meanPct: pct(m), halfWidthPct };
  }
  return { device, at, pairs: used.length, metrics };
}

const file = (stateDir: string) => path.join(stateDir, "calibration.json");

export function readCalibrations(stateDir: string): Record<string, Calibration> {
  try {
    return JSON.parse(fs.readFileSync(file(stateDir), "utf-8"));
  } catch {
    return {};
  }
}

export function readCalibration(stateDir: string, device: string): Calibration | undefined {
  return readCalibrations(stateDir)[device];
}

export function writeCalibration(stateDir: string, c: Calibration): void {
  const all = readCalibrations(stateDir);
  all[c.device] = c;
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(file(stateDir), JSON.stringify(all, null, 1));
}

/** Per-metric noise floors for trials: max(configured floor, calibrated half-width at the last look). */
export function floorsFrom(cal: Calibration | undefined, cfg: LoomConfig): Record<string, number> {
  if (!cal) return {};
  const last = String(cfg.measure.looks.at(-1));
  return Object.fromEntries(Object.entries(cal.metrics).map(([k, m]) => [k, Math.max(cfg.noiseFloorPct, m.halfWidthPct[last] ?? cfg.noiseFloorPct)]));
}

/** Run an A/A calibration on the champion's package. */
export async function runCalibration(md: MeasureDeps, cfg: LoomConfig, pkg: string, pairs: number, device: string, now = () => new Date()): Promise<{ ok: true; cal: Calibration } | { ok: false; detail: string }> {
  const t0 = Date.now();
  const r = await runRounds(md, pkg, pkg, pairs, 0);
  if (!r.ok) return { ok: false, detail: r.detail };
  // The same outlier rule trials use, so the floor it sets matches what a trial can actually resolve.
  let rounds = r.rounds;
  const replaced: Round[] = [];
  for (const i of outlierRounds(rounds, cfg).slice(0, cfg.measure.maxRemeasure)) {
    const again = await runRounds(md, pkg, pkg, 1, i);
    if (!again.ok) return { ok: false, detail: again.detail };
    replaced.push(rounds[i]);
    rounds = rounds.map((x, j) => (j === i ? again.rounds[0] : x));
  }
  const cal = computeCalibration(rounds, cfg.measure.looks, device, now().toISOString(), cfg.measure.armDiffC);
  if (replaced.length) cal.replaced = replaced;
  cal.perfSeconds = (Date.now() - t0) / 1000 / (2 * pairs);
  cal.rounds = rounds;
  return { ok: true, cal };
}

export function formatCalibration(c: Calibration, cfg: LoomConfig): string {
  const looks = cfg.measure.looks.map(String);
  const lines = [`A/A calibration on ${c.device}, ${c.pairs} pairs${c.perfSeconds ? `, ${c.perfSeconds.toFixed(0)} s per perf run` : ""}:`];
  for (const [k, m] of Object.entries(c.metrics)) {
    lines.push(`  ${k}: resolvable ${looks.map((n) => `±${(m.halfWidthPct[n] ?? NaN).toFixed(2)}% at ${n} pairs`).join(", ")}; A/A mean ${m.meanPct >= 0 ? "+" : ""}${m.meanPct.toFixed(2)}%`);
  }
  const floors = floorsFrom(c, cfg);
  lines.push(`trial noise floors: ${Object.entries(floors).map(([k, f]) => `${k} ${f.toFixed(2)}%`).join(", ")}`);
  return lines.join("\n");
}
