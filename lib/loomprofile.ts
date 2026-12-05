/**
 * `loom_profile`: profile the champion (or the baseline) in a chosen scenario, on demand, without a trial. In the
 * Inkling session the agent hand-wrote profile parsers 97 times; here it names a scenario and gets the table: GPU busy
 * against wall time (host and launch overhead), cost per step, kernel families with the bandwidth they achieve, the
 * top kernels, and the change since the baseline.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fillTemplate } from "./config.ts";
import { preflight } from "./gpu.ts";
import type { KernelResources } from "./kernels.ts";
import { packageReport } from "./loomreport.ts";
import { benchFor, roofFor } from "./roofline.ts";
import { analyzeProfile, diagnose, formatAnalysis, formatTimeline, loadFamilies, parseTimeline, profileRuns, readRoofline } from "./profile.ts";
import { inFlight } from "./queue.ts";
import { shell, localEnv } from "./platform.ts";
import { readState, setMeasuring, updateState } from "./state.ts";
import { algorithmicChecklist, formatAlgorithmicChecklist } from "./siblings.ts";
import type { TrialDeps } from "./trial.ts";

export const SCENARIOS = ["dec", "pf2k", "pf8k", "long32k", "long64k", "c4"] as const;

/**
 * The flags that switch a profile_hal.py command to timeline mode (profile.timeline): where the bundle goes and the
 * workspace's reader and metrics tools. Empty when timeline mode is off. Shared by loom_profile and the trial's profile.
 */
export function timelineFlags(cfg: LoomConfig, cacheDir: string, pkg: string, key: string): string {
  const tl = cfg.profile.timeline;
  if (!tl) return "";
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const ws = (s: string) => s.replaceAll("{workspace}", cfg.workspace);
  fs.mkdirSync(cacheDir, { recursive: true });
  return ` --timeline ${q(path.join(cacheDir, `${path.basename(pkg)}.${key}.irpf`))} --irpf-reader ${q(ws(tl.reader))}${tl.metrics ? ` --gpu-metrics ${q(ws(tl.metrics))}` : ""}`;
}

export interface ProfileInput {
  scenario: string;
  /** Pin the draft depth (0: undrafted decode). */
  depth?: number;
  reps?: number;
  /** champion (default) or baseline. */
  target?: "champion" | "baseline";
}

export async function loomProfile(d: Pick<TrialDeps, "cfg" | "run" | "probe" | "owned" | "trace">, input: ProfileInput): Promise<string> {
  const { cfg } = d;
  const tpl = cfg.commands.profile;
  if (!tpl) return "commands.profile is not configured in loom-distro.json.";
  if (!(SCENARIOS as readonly string[]).includes(input.scenario)) return `Unknown scenario ${input.scenario}: use one of ${SCENARIOS.join(", ")}.`;
  if (input.scenario !== "dec" && !tpl.includes("{scenario}")) return `commands.profile has no {scenario} placeholder, so it only profiles decode (dec). Add --scenario {scenario} to it (profile_hal.py takes it).`;
  const st = readState(cfg.stateDir);
  const target = input.target === "baseline" ? st.baseline : st.champion;
  if (!target?.pkg) return `No ${input.target ?? "champion"} package yet: run loom_try first.`;
  // The GPU is shared with trials: profiling during one would distort its measurement.
  if (st.busy || st.measuring || inFlight(cfg.stateDir).length) return "A trial or measurement is running; profile after its result arrives (profiling now would distort it).";
  const own = d.owned?.();
  const pf = await preflight(cfg, d.probe, own?.pids, own?.roots);
  if (!pf.ok) return `Not started: ${pf.refusals.join("; ")}.`;

  // Timeline mode (profile.timeline) profiles the measured requests only, so it is cached apart from statistics runs.
  const tl = cfg.profile.timeline;
  const key = `${input.scenario}${input.depth !== undefined ? `-d${input.depth}` : ""}${tl ? "-timeline" : ""}`;
  const cacheDir = path.join(cfg.stateDir, "profiles");
  const exec = async (pkg: string) => {
    const cmd = fillTemplate(tpl, { pkg, scenario: input.scenario, workspace: cfg.workspace, python: cfg.python, venv: cfg.venv, skills: cfg.skillsDir, label: "profile", src: "", hash: "profile" }) + (input.depth !== undefined ? ` --depth ${input.depth}` : "") + timelineFlags(cfg, cacheDir, pkg, key);
    return d.run(...shell(cmd), { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 3_600_000 });
  };
  const reps = Math.max(1, Math.min(input.reps ?? cfg.profile.reps, 5));
  updateState(cfg.stateDir, (s) => {
    setMeasuring(s, "profile", key);
  });
  try {
    const t = await profileRuns(cacheDir, target.pkg, key, reps, (p) => exec(p));
    if (!t) return "The profile command produced no dispatch statistics (see the server log next to the package).";
    updateState(cfg.stateDir, (s) => {
      s.lastProfile = { at: new Date().toISOString(), trialSeq: s.trialSeq ?? 0, scenario: key };
    });
    // The other end of the progress: the baseline's profile of the same scenario, when profiling the champion.
    const other = input.target !== "baseline" && st.baseline?.pkg && st.baseline.pkg !== target.pkg ? await profileRuns(cacheDir, st.baseline.pkg, key, reps, (p) => exec(p)) : undefined;
    const roofline = cfg.profile.roofline ? readRoofline(cfg.profile.roofline) : undefined;
    const opts = { families: loadFamilies(cfg.profile.families, cfg.workspace), roofline, familyKinds: cfg.profile.familyKinds };
    const a = analyzeProfile(t.merged, t.meta, opts);
    const b = other ? analyzeProfile(other.merged, other.meta, opts) : undefined;
    d.trace?.emit("profile", { scenario: key, target: target.label, runs: t.merged.runs, busyMs: a.busyMs, overheadPct: a.overheadPct, dropped: a.dropped });
    const title = `${input.target ?? "champion"} ${target.label}${b ? ` (changes vs baseline ${st.baseline!.label})` : ""}`;
    const timeline = tl ? parseTimeline(t.texts.at(-1) ?? "") : undefined;
    // Witnesses for the hot kernels: the profiled package's compile report (compiled once per package and kernel; the
    // profile hold is still ours, so nothing measures meanwhile) and the family's achieved bandwidth, when known.
    const statics: Record<string, KernelResources> = {};
    const roof: Record<string, Awaited<ReturnType<typeof roofFor>>> = {};
    const bw: Record<string, { family: string; pct: number }> = {};
    for (const k of timeline?.top.slice(0, 4) ?? []) {
      const r = await packageReport(d, { pkg: target.pkg, label: target.label, pkgHash: (target as { pkgHash?: string }).pkgHash }, k.name, false).catch(() => ({ res: undefined }));
      if (r.res) statics[k.name] = r.res;
      const fam = a.families.find((f) => f.kernels.includes(k.name) && f.bwPct !== undefined);
      if (fam) bw[k.name] = { family: fam.name, pct: fam.bwPct! };
      // A static-shape microbenchmark for the kernel or its family: its roofline at the clock this profile ran at.
      const bench = benchFor(cfg.profile.microbench, opts.families, k.name);
      if (bench) roof[k.name] = await roofFor(d, bench, timeline?.metrics?.gfxclk_mhz?.mean ?? 2900).catch((e) => ({ error: String(e?.message ?? e) }));
    }
    return [
      `${title}`,
      formatAnalysis(a, b, 12).replace(/vs champion/g, "vs baseline"),
      ...(timeline ? [formatTimeline(timeline, input.scenario.startsWith("pf") ? undefined : t.meta?.steps, { statics, bw, kernelMs: a.busyMs, roof })] : tl ? ["timeline: the profile printed no timeline line (see the server log next to the package)"] : []),
      diagnose(t.merged, other?.merged, { tokens: input.scenario === "dec" ? t.meta?.completion_tokens : undefined, roofline: input.scenario === "dec" ? roofline : undefined, top: 10 }).replace(/champion/g, "baseline"),
      formatAlgorithmicChecklist(algorithmicChecklist({ scenario: input.scenario, championMetrics: st.champion?.metrics })),
      `raw statistics: ${path.join(cacheDir, `${path.basename(target.pkg)}.${key}.json`)}`,
    ].join("\n");
  } finally {
    updateState(cfg.stateDir, (s) => {
      setMeasuring(s, "profile", undefined);
    });
  }
}
