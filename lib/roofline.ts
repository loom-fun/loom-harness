/**
 * Roofline verdicts for hot kernels (docs/redesign-2026-11-25.md F7): a kernel with a static-shape microbenchmark
 * (profile.microbench: kernel or family name -> .loom file) is timed with loom-benchmark and read with the workspace's
 * kernel_roofline.py, which divides the compiler's modeled dynamic counts by the measured device time: achieved DRAM or
 * cache GB/s and VALU, WMMA, LDS and SALU utilisation, and names the roof the kernel is pressed against. Real kernels
 * mostly take runtime shapes (no folded counts), hence the static-shape copies. The run is cached by the bench file's
 * content: the file, not the package, decides what is measured.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { type Runner, tailText } from "./exec.ts";
import { isWindows } from "./platform.ts";
import type { Families } from "./profile.ts";

export interface Roof {
  bench: string;
  verdict: string;
  /** Utilisation of each roof, 0..1+ (kernel_roofline.py). */
  utilisation: Record<string, number>;
  sclkMhz: number;
}

/** The microbenchmark for a kernel: its own entry, else its family's (first family regex that matches it). */
export function benchFor(map: Record<string, string> | undefined, families: Families | undefined, kernel: string): string | undefined {
  if (!map) return undefined;
  if (map[kernel]) return map[kernel];
  const fam = families?.find(([, rx]) => rx.test(kernel))?.[0];
  return fam ? map[fam] : undefined;
}

/**
 * Time the bench (once per bench content) and read its roofline at sclkMhz. Undefined with the reason when it cannot:
 * no roofline tool configured, the file is missing, or a step failed.
 */
export async function roofFor(d: { cfg: LoomConfig; run: Runner }, bench: string, sclkMhz: number): Promise<Roof | { error: string }> {
  const { cfg } = d;
  const tool = cfg.profile.timeline?.roofline?.replaceAll("{workspace}", cfg.workspace);
  if (!tool) return { error: "no roofline tool (profile.timeline.roofline)" };
  const file = path.resolve(cfg.workspace, bench);
  let text: Buffer;
  try {
    text = fs.readFileSync(file);
  } catch {
    return { error: `microbenchmark ${bench} not found` };
  }
  const dir = path.join(cfg.stateDir, "roofline");
  fs.mkdirSync(dir, { recursive: true });
  const out = path.join(dir, `${path.basename(file, ".loom")}.${createHash("sha256").update(text).digest("hex").slice(0, 12)}.jsonl`);
  if (!fs.existsSync(out)) {
    const exe = path.join(cfg.venv, isWindows() ? "Scripts" : "bin", isWindows() ? "loom-benchmark.exe" : "loom-benchmark");
    const r = await d.run(exe, [file, "--device=amdgpu", "--measure=dispatch_complete", "--batch-size=16", "--profile-final-batch=true", "--output-format=jsonl", `--output=${out}.tmp`], { cwd: cfg.workspace, timeoutMs: 900_000 });
    if (r.code !== 0 || !fs.existsSync(`${out}.tmp`)) return { error: `loom-benchmark failed on ${bench} (exit ${r.code}): ${tailText(r.stderr || r.stdout, 200)}` };
    fs.renameSync(`${out}.tmp`, out);
  }
  const r = await d.run(cfg.python, [tool, out, "--sclk-mhz", String(Math.round(sclkMhz)), "--dram-GBps", String(cfg.profile.ceilingGBps ?? 223), "--json"], { cwd: cfg.workspace, timeoutMs: 120_000 });
  try {
    const rows = JSON.parse(r.stdout.trim().split("\n").at(-1) ?? "[]");
    const row = rows[0];
    if (!row?.verdict) throw new Error("no verdict");
    return { bench, verdict: String(row.verdict), utilisation: row.utilisation ?? {}, sclkMhz };
  } catch {
    return { error: `kernel_roofline.py gave no verdict for ${bench}: ${tailText(r.stderr || r.stdout, 200)}` };
  }
}
