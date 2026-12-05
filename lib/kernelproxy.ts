/**
 * Per-kernel device time as the decision metric for an exact, kernel-local change (measure.kernelProxy, off by
 * default). End-to-end tok/s moves by a kernel's share of the step times its gain, so a 3% kernel win on a 5% kernel is
 * 0.15% end to end, under any trial's noise floor; the kernel's own HAL time sees it directly (the CUPED / Amdahl
 * argument). End-to-end tok/s stays as a non-inferiority guard, so the change cannot cost the model anything.
 *
 * Precondition: the proxy's own noise, from an A/A on this machine (try.mjs WORKSPACE --calibrate --proxy k1,k2),
 * stored as <kernel>.kernel_ms metrics in the calibration (names ending in _ms: lower is better). Without it the trial is measured end to end as usual.
 */

import type { LoomConfig } from "./config.ts";
import { changedKernels } from "./kernelscope.ts";
import type { PerfResult } from "./measure.ts";
import { parseHalStats, parseProfileMeta } from "./profile.ts";

/** The kernels a trial may be judged on by their own time: exact, declared, and the only thing that changed. */
export function proxyKernels(cfg: LoomConfig, input: { exact?: boolean; kernels?: string[]; fix?: boolean }, champPkg: string | undefined, pkg: string): string[] | undefined {
  if (!cfg.measure.kernelProxy.enabled || !input.exact || input.fix || !input.kernels?.length || !champPkg) return undefined;
  if (!cfg.commands.profile?.includes("{scenario}")) return undefined;
  const scope = changedKernels(champPkg, pkg);
  if ("notLocal" in scope || !scope.kernels.length) return undefined;
  // Every changed kernel must be one the trial declared (a kernel it did not mean to change would go unjudged).
  if (!scope.kernels.every((k) => input.kernels!.some((d) => k === d || k.startsWith(d)))) return undefined;
  return scope.kernels;
}

/** From a profile run's output: device time per step of each kernel, and their sum (kernel_ms). */
export function proxyMetrics(output: string, kernels: string[]): PerfResult {
  const p = parseHalStats(output);
  const meta = parseProfileMeta(output);
  if (!p) return { ok: false, detail: "no dispatch statistics in the profile output" };
  const per = meta?.steps && meta.steps > 0 ? meta.steps : 1;
  const metrics: Record<string, number> = {};
  let total = 0;
  for (const k of kernels) {
    const ms = p.kernels.filter((x) => x.name === k || x.name.startsWith(k)).reduce((a, x) => a + x.totalMs, 0) / per;
    if (ms <= 0) return { ok: false, detail: `${k} was not dispatched in the profile` };
    metrics[`${k}.kernel_ms`] = ms;
    total += ms;
  }
  metrics.kernel_ms = total;
  return { ok: true, metrics };
}

/** The proxy's floor for a set of kernels: the widest of their calibrated floors, or undefined if any is uncalibrated. */
export function proxyFloor(floors: Record<string, number>, kernels: string[]): number | undefined {
  const f = kernels.map((k) => floors[`${k}.kernel_ms`]);
  return f.every((x) => x !== undefined) ? Math.max(...(f as number[])) : undefined;
}
