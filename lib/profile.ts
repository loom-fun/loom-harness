/**
 * Per-kernel feedback for a trial, interpreted rather than raw. In the Inkling session the agent hand-wrote a
 * parser for loom-serve's HAL dispatch statistics 97 times. Here the harness parses them, compares the trial's
 * kernels with the champion's, and attaches a short table: the kernels that dominate the step, what changed, and
 * how far the step is from the memory-bandwidth floor. The literature's evidence is that interpreted feedback
 * beats raw counters (KernelPro, arXiv 2606.26453: micro-profiling tools vs raw metrics, p < 0.0001), and that
 * distance to the speed-of-light bound is a good steering signal (arXiv 2603.29010).
 *
 * Input format (loom-serve's IREE HAL statistics):
 *   dispatch_function_total=5429.091 ms
 *   session=1 dispatch g_mv_q8_0_k2304_t16_q8  count=240 total=9.087 ms avg=37.862 us
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { KernelResources } from "./kernels.ts";

export interface KernelStat {
  name: string;
  count: number;
  totalMs: number;
}

export interface Profile {
  totalMs: number;
  kernels: KernelStat[];
  /** Records the HAL dropped between flushes: the totals are an undercount when this is non-zero. */
  dropped?: number;
}

const toMs = (v: number, unit: string) => v * ({ s: 1000, ms: 1, us: 1e-3, "µs": 1e-3, ns: 1e-6 } as Record<string, number>)[unit];

export function parseHalStats(text: string): Profile | undefined {
  const by = new Map<string, KernelStat>();
  const re = /dispatch\s+(\S+)\s+count=(\d+)\s+total=([0-9.]+)\s*(s|ms|us|µs|ns)\b/g;
  for (const m of text.matchAll(re)) {
    const ms = toMs(Number(m[3]), m[4]);
    if (!Number.isFinite(ms)) continue;
    const k = by.get(m[1]) ?? { name: m[1], count: 0, totalMs: 0 };
    k.count += Number(m[2]);
    k.totalMs += ms;
    by.set(m[1], k);
  }
  if (!by.size) return undefined;
  const kernels = [...by.values()].sort((a, b) => b.totalMs - a.totalMs);
  const t = /dispatch_function_total=([0-9.]+)\s*(s|ms|us|µs|ns)\b/.exec(text);
  const sum = kernels.reduce((a, k) => a + k.totalMs, 0);
  const totalMs = t && toMs(Number(t[1]), t[2]) > 0 ? toMs(Number(t[1]), t[2]) : sum;
  const dropped = [...text.matchAll(/dropped_records=(\d+)/g)].reduce((a, m) => a + Number(m[1]), 0);
  return { totalMs, kernels, ...(dropped ? { dropped } : {}) };
}

export interface Roofline {
  bw: number;
  weightBytesPerToken: number;
  /** Weight bytes read per forward pass, by kind (attn, experts (active), embed/head, ...), when the file has them. */
  bytesByKind?: Record<string, number>;
  flops?: number;
}

export function readRoofline(file: string): Roofline | undefined {
  try {
    const r = JSON.parse(fs.readFileSync(file, "utf-8"));
    if (typeof r.bw === "number" && typeof r.weight_bytes_per_token === "number") {
      return { bw: r.bw, weightBytesPerToken: r.weight_bytes_per_token, ...(r.bytes_by_kind ? { bytesByKind: r.bytes_by_kind } : {}), ...(typeof r.flops === "number" ? { flops: r.flops } : {}) };
    }
  } catch {
    // no roofline: the table simply has no floor line
  }
  return undefined;
}

/** The bandwidth floor for one decode token: every weight byte read once at full bandwidth. */
export const floorMsPerToken = (r: Roofline) => (r.weightBytesPerToken / r.bw) * 1000;

const fmtUs = (ms: number) => (ms >= 1 ? `${ms.toFixed(2)} ms` : `${(ms * 1000).toFixed(1)} us`);
const pct = (x: number) => `${x >= 0 ? "+" : ""}${x.toFixed(0)}%`;

/**
 * The feedback table, kept under about 1 KB: the step time and its distance to the floor, the top kernels with
 * their share of the step and change against the champion, and the largest movers that are not in the top.
 */
export function diagnose(trial: Profile, champ: Profile | undefined, opts: { tokens?: number; roofline?: Roofline; top?: number } = {}): string {
  const top = opts.top ?? 4;
  const lines: string[] = [];
  const perTok = (ms: number) => (opts.tokens ? ms / opts.tokens : undefined);
  const step = perTok(trial.totalMs);
  const champStep = champ ? perTok(champ.totalMs) : undefined;
  if (step !== undefined) {
    let line = `GPU time per token: ${fmtUs(step)}`;
    if (champStep !== undefined) line += ` (champion ${fmtUs(champStep)}, ${pct(((step - champStep) / champStep) * 100)})`;
    let below = false;
    if (opts.roofline) {
      const floor = floorMsPerToken(opts.roofline);
      line += `; bandwidth floor ${fmtUs(floor)}, so ${(step / floor).toFixed(2)}x the floor`;
      below = step < floor * 0.97;
    }
    lines.push(line);
    // Faster than reading every weight once is impossible for decode: the measurement, the token count, or the
    // roofline is wrong (or work is being skipped). Benchmark-gaming detection in the SOL paper works this way.
    if (below) lines.push("WARNING: below the bandwidth floor. Check that every layer ran and the token count is right before trusting this result.");
  } else {
    lines.push(`GPU time in profile: ${fmtUs(trial.totalMs)}${champ ? ` (champion ${fmtUs(champ.totalMs)})` : ""}`);
  }
  const champBy = new Map(champ?.kernels.map((k) => [k.name, k]) ?? []);
  const row = (k: KernelStat) => {
    const share = (k.totalMs / trial.totalMs) * 100;
    const c = champBy.get(k.name);
    const per = perTok(k.totalMs);
    const delta = c ? ` ${pct(((k.totalMs - c.totalMs) / c.totalMs) * 100)}` : champ ? " new" : "";
    return `  ${k.name}: ${share.toFixed(0)}% of GPU time${per !== undefined ? `, ${fmtUs(per)}/token` : ""}, ${k.count} calls${delta}`;
  };
  lines.push(`top kernels${champ ? " (change vs champion)" : ""}:`);
  for (const k of trial.kernels.slice(0, top)) lines.push(row(k));
  if (champ) {
    const topNames = new Set(trial.kernels.slice(0, top).map((k) => k.name));
    const movers = trial.kernels
      .filter((k) => !topNames.has(k.name) && champBy.has(k.name))
      .map((k) => ({ k, d: k.totalMs - champBy.get(k.name)!.totalMs }))
      .filter((x) => Math.abs(x.d) / trial.totalMs > 0.005)
      .sort((a, b) => Math.abs(b.d) - Math.abs(a.d))
      .slice(0, 2);
    const added = trial.kernels.filter((k) => !topNames.has(k.name) && !champBy.has(k.name) && k.totalMs / trial.totalMs > 0.005).slice(0, 2);
    if (movers.length || added.length) {
      lines.push("largest other changes:");
      for (const { k } of movers) lines.push(row(k));
      for (const k of added) lines.push(row(k));
    }
    const gone = champ.kernels.filter((k) => !trial.kernels.some((t) => t.name === k.name) && k.totalMs / champ.totalMs > 0.005).slice(0, 2);
    for (const k of gone) lines.push(`  ${k.name}: no longer dispatched (was ${((k.totalMs / champ.totalMs) * 100).toFixed(0)}% of GPU time)`);
  }
  return lines.join("\n");
}

export interface Shift {
  name: string;
  /** Change of the kernel's time against the champion, percent. */
  deltaPct: number;
  /** The change as a share of the champion's whole profile, percent. */
  stepPct: number;
}

/** Kernels in both profiles whose time moved by at least `minPct` and by at least `minStepPct` of the whole step. */
export function kernelShifts(trial: Profile, champ: Profile, opts: { minPct: number; minStepPct: number; cvPct?: Record<string, number> }): Shift[] {
  const by = new Map(champ.kernels.map((k) => [k.name, k]));
  return trial.kernels
    .filter((k) => by.has(k.name) && by.get(k.name)!.totalMs > 0)
    .map((k) => {
      const c = by.get(k.name)!;
      return { name: k.name, deltaPct: ((k.totalMs - c.totalMs) / c.totalMs) * 100, stepPct: ((k.totalMs - c.totalMs) / champ.totalMs) * 100 };
    })
    // With repeated runs, a kernel must also move beyond three times its own run-to-run spread.
    .filter((s) => Math.abs(s.deltaPct) >= Math.max(opts.minPct, 3 * (opts.cvPct?.[s.name] ?? 0)) && Math.abs(s.stepPct) >= opts.minStepPct)
    .sort((a, b) => Math.abs(b.stepPct) - Math.abs(a.stepPct));
}

/**
 * Side effects worth a look before a conclusion is drawn (the Inkling Lever 1a: a change meant for the q4 and
 * dsp_full_v2 kernels made the untouched q1 path 24-28% slower, and it changed four things at once):
 * - kernels outside the ones the change declares that moved: an edit may have leaked into another path;
 * - some kernels faster and others slower: the change may bundle several effects, and its net hides them.
 */
export function sideEffects(shifts: Shift[], declared: string[] = []): string | undefined {
  const fmt = (s: Shift) => `${s.name} ${s.deltaPct >= 0 ? "+" : ""}${s.deltaPct.toFixed(0)}%`;
  const notes: string[] = [];
  if (declared.length) {
    const outside = shifts.filter((s) => !declared.some((d) => s.name.includes(d)));
    if (outside.length) notes.push(`kernels outside the declared ones (${declared.join(", ")}) moved: ${outside.slice(0, 4).map(fmt).join(", ")}. Check whether an edit leaked into that path before drawing conclusions`);
  }
  const faster = shifts.filter((s) => s.deltaPct < 0);
  const slower = shifts.filter((s) => s.deltaPct > 0);
  if (faster.length && slower.length) notes.push(`some kernels got faster (${faster.slice(0, 3).map(fmt).join(", ")}) and others slower (${slower.slice(0, 3).map(fmt).join(", ")}): the change may bundle several effects; split it to tell them apart before keeping or closing the lever`);
  return notes.length ? `side effects: ${notes.join("; ")}` : undefined;
}


/* ------------------------------------------------------------------------------------------ */
/* scenario profiles: per step, by family, overhead, bandwidth, repeated runs                  */

/** What profile_hal.py says it profiled (its last JSON line). */
export interface ProfileMeta {
  scenario: string;
  requests: number;
  prompt_tokens: number;
  completion_tokens: number;
  /** Forward passes for decode: generated tokens minus accepted draft tokens. */
  steps: number;
  wall_ms: number;
  depth?: number | null;
}

export function parseProfileMeta(text: string): ProfileMeta | undefined {
  for (const line of text.trim().split("\n").reverse()) {
    if (!line.startsWith("{")) continue;
    try {
      const j = JSON.parse(line);
      if (typeof j.scenario === "string") return j as ProfileMeta;
    } catch {
      // not the meta line
    }
  }
  return undefined;
}

export type Families = Array<[string, RegExp]>;

/**
 * Kernel families, first matching regex wins (the loom-benchmark profile_families.json format: [[name, regex], ...]).
 * From a file (relative to the workspace) or inline; kernels that match none are their own family.
 */
export function loadFamilies(spec: string | Array<[string, string]> | undefined, workspace: string): Families {
  let raw: Array<[string, string]> = [];
  try {
    raw = typeof spec === "string" ? JSON.parse(fs.readFileSync(path.resolve(workspace, spec), "utf-8")) : (spec ?? []);
  } catch {
    return [];
  }
  return raw.filter((r) => Array.isArray(r) && r.length === 2).map(([n, rx]) => [String(n), new RegExp(String(rx))]);
}

export interface Merged extends Profile {
  /** Coefficient of variation of each kernel's time over the runs, percent (only with two runs or more). */
  cvPct?: Record<string, number>;
  runs: number;
}

/** Several profiles of the same package and scenario: mean per kernel, and how much each kernel's time varies. */
export function mergeProfiles(ps: Profile[]): Merged {
  if (ps.length === 1) return { ...ps[0], runs: 1 };
  const names = new Set(ps.flatMap((p) => p.kernels.map((k) => k.name)));
  const kernels: KernelStat[] = [];
  const cvPct: Record<string, number> = {};
  for (const n of names) {
    const xs = ps.map((p) => p.kernels.find((k) => k.name === n));
    const ms = xs.map((k) => k?.totalMs ?? 0);
    const mean = ms.reduce((a, b) => a + b, 0) / ms.length;
    const sd = Math.sqrt(ms.reduce((a, b) => a + (b - mean) ** 2, 0) / (ms.length - 1));
    cvPct[n] = mean > 0 ? (sd / mean) * 100 : 0;
    kernels.push({ name: n, count: Math.round(xs.reduce((a, k) => a + (k?.count ?? 0), 0) / ps.length), totalMs: mean });
  }
  kernels.sort((a, b) => b.totalMs - a.totalMs);
  const dropped = ps.reduce((a, p) => a + (p.dropped ?? 0), 0);
  return { totalMs: ps.reduce((a, p) => a + p.totalMs, 0) / ps.length, kernels, cvPct, runs: ps.length, ...(dropped ? { dropped } : {}) };
}

export interface FamilyRow {
  name: string;
  ms: number;
  sharePct: number;
  msPerStep?: number;
  dispatches: number;
  /** Weight bytes this family reads per forward pass (from the roofline's bytes by kind), and what that achieves. */
  gbps?: number;
  bwPct?: number;
  /** The family's kernels, largest first (a few). */
  kernels: string[];
}

export interface Analysis {
  scenario: string;
  busyMs: number;
  wallMs?: number;
  /** Share of the requests' wall time the GPU was not running kernels: host work, launches, idle gaps. */
  overheadPct?: number;
  steps?: number;
  msPerStep?: number;
  dispatchesPerStep?: number;
  families: FamilyRow[];
  dropped?: number;
  runs: number;
}

/**
 * Per scenario: GPU busy time against the requests' wall time (the rest is host, launch and idle overhead), per step
 * costs, and kernel families with the bandwidth each achieves on the weights it reads (familyKinds maps a family to
 * the roofline's weight kinds; decode only, where every pass reads its weights once).
 */
export function analyzeProfile(p: Merged, meta: ProfileMeta | undefined, opts: { families?: Families; roofline?: Roofline; familyKinds?: Record<string, string[]> } = {}): Analysis {
  const busyMs = p.kernels.reduce((a, k) => a + k.totalMs, 0);
  const steps = meta && meta.scenario !== "pf2k" && meta.scenario !== "pf8k" && meta.steps > 0 ? meta.steps : undefined;
  const by = new Map<string, FamilyRow>();
  for (const k of p.kernels) {
    const fam = opts.families?.find(([, rx]) => rx.test(k.name))?.[0] ?? k.name;
    const row = by.get(fam) ?? { name: fam, ms: 0, sharePct: 0, dispatches: 0, kernels: [] };
    row.ms += k.totalMs;
    if (row.kernels.length < 8) row.kernels.push(k.name);
    row.dispatches += k.count;
    by.set(fam, row);
  }
  const families = [...by.values()].sort((a, b) => b.ms - a.ms);
  for (const f of families) {
    f.sharePct = busyMs > 0 ? (f.ms / busyMs) * 100 : 0;
    if (steps) f.msPerStep = f.ms / steps;
    const kinds = opts.familyKinds?.[f.name];
    const bytes = kinds && opts.roofline?.bytesByKind ? kinds.reduce((a, k) => a + (opts.roofline!.bytesByKind![k] ?? 0), 0) : 0;
    // Only for undrafted decode: a drafted verify step runs several tokens, which read more than one token's weights
    // (more experts), so bytes per step are unknown and a bandwidth figure would understate use.
    const undrafted = meta?.depth === 0 || (meta !== undefined && meta.steps >= meta.completion_tokens);
    if (bytes && f.msPerStep && meta?.scenario === "dec" && undrafted) {
      f.gbps = bytes / (f.msPerStep / 1000) / 1e9;
      f.bwPct = (f.gbps * 1e9 * 100) / opts.roofline!.bw;
    }
  }
  const wallMs = meta?.wall_ms;
  const dispatches = p.kernels.reduce((a, k) => a + k.count, 0);
  return {
    scenario: meta?.scenario ?? "dec",
    busyMs,
    // Kernel time above the requests' wall time (the warm-up's kernels are in the totals, or kernels overlapped):
    // the overhead is unknown, not negative or zero.
    ...(wallMs ? { wallMs, ...(busyMs <= wallMs ? { overheadPct: 100 - (busyMs / wallMs) * 100 } : {}) } : {}),
    ...(steps ? { steps, msPerStep: busyMs / steps, dispatchesPerStep: dispatches / steps } : {}),
    families,
    ...(p.dropped ? { dropped: p.dropped } : {}),
    runs: p.runs,
  };
}

const f1 = (x: number) => (x >= 100 ? x.toFixed(0) : x.toFixed(1));

/** The profile as the agent sees it, about 1.5 KB; the champion's analysis of the same scenario adds a change column. */
export function formatAnalysis(a: Analysis, champ?: Analysis, top = 8): string {
  const lines: string[] = [];
  const wall = !a.wallMs ? "" : a.overheadPct !== undefined ? ` of ${f1(a.wallMs)} ms wall (overhead ${f1(a.overheadPct)}%: host, launches, idle)` : ` in ${f1(a.wallMs)} ms of requests (more kernel time than wall time: the warm-up's kernels are counted, or kernels overlapped; overhead unknown)`;
  const head = [`profile ${a.scenario}${a.runs > 1 ? ` (${a.runs} runs)` : ""}: GPU busy ${f1(a.busyMs)} ms${wall}`];
  if (a.msPerStep) head.push(`${a.msPerStep.toFixed(2)} ms and ${Math.round(a.dispatchesPerStep!)} dispatches per step over ${a.steps} steps`);
  lines.push(head.join("; "));
  if (a.dropped) lines.push(`WARNING: ${a.dropped} dispatch records were dropped: these totals undercount; shorten the flush interval or the scenario before trusting them.`);
  const cf = new Map(champ?.families.map((f) => [f.name, f]) ?? []);
  for (const f of a.families.slice(0, top)) {
    const c = cf.get(f.name);
    const per = f.msPerStep !== undefined ? `${(f.msPerStep * 1000).toFixed(0)} us/step` : `${f1(f.ms)} ms`;
    const bw = f.gbps !== undefined ? `, ${f.gbps.toFixed(0)} GB/s = ${f.bwPct!.toFixed(0)}% of bandwidth` : "";
    const delta = c ? ` (${(((f.ms / (a.steps ?? 1) - c.ms / (champ!.steps ?? 1)) / (c.ms / (champ!.steps ?? 1))) * 100).toFixed(0)}% vs champion)` : champ ? " (new)" : "";
    lines.push(`  ${f.name}: ${f.sharePct.toFixed(0)}%, ${per}, ${f.dispatches} dispatches${bw}${delta}`);
  }
  if (a.families.length > top) lines.push(`  ... ${a.families.length - top} more families`);
  return lines.join("\n");
}

/**
 * Profile a package in one scenario `reps` times, reusing earlier runs cached for it (a package never changes once
 * built). `exec` runs the profile command; its output is the statistics block and profile_hal.py's meta line.
 */
export async function profileRuns(cacheDir: string, pkg: string, scenario: string, reps: number, exec: (pkg: string, scenario: string) => Promise<{ code: number | null; stdout: string }>): Promise<{ merged: Merged; meta?: ProfileMeta; texts: string[] } | undefined> {
  const file = path.join(cacheDir, `${path.basename(pkg)}.${scenario}.json`);
  let texts: string[] = [];
  try {
    texts = JSON.parse(fs.readFileSync(file, "utf-8")).texts ?? [];
  } catch {
    // nothing cached yet
  }
  while (texts.length < reps) {
    const r = await exec(pkg, scenario);
    if (r.code !== 0 || !parseHalStats(r.stdout)) break;
    texts.push(r.stdout);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ texts }));
  }
  const runs = texts.map(parseHalStats).filter((x): x is Profile => !!x).slice(0, Math.max(reps, 1));
  if (!runs.length) return undefined;
  return { merged: mergeProfiles(runs), meta: parseProfileMeta(texts[0]), texts };
}

/* ------------------------------------------------------------------------------------------ */
/* timeline mode (redesign F7): the HAL timeline of the measured requests, read with the workspace's reader  */

/** What profile_hal.py --timeline prints as {"timeline": ...} (scripts/loom/timeline.py). */
export interface Timeline {
  window: string;
  span_ms: number;
  busy_ms: number;
  busy_pct: number;
  idle_ms: number;
  dispatches: number;
  dropped_records?: number;
  small_gap_us: number;
  idle_small_ms: number;
  mean_gap_us: number;
  host_gap_us: number;
  host_gaps: { count: number; total_ms: number; pairs: Array<{ after: string; before: string; count: number; total_ms: number }> };
  instrumentation_ms?: number;
  top: Array<{ name: string; count: number; total_ms: number; min_us: number; mean_us: number; max_us: number; distinct_grids: number }>;
  trace?: string;
  metrics?: { error?: string; samples?: number; throttle?: Record<string, number>; gfxclk_mhz?: Stat; gfx_maxfreq_mhz?: Stat; fclk_mhz?: Stat; socket_mw?: Stat; temp_gfx_c?: Stat };
}
type Stat = { mean: number; min: number; max: number };

export function parseTimeline(text: string): Timeline | undefined {
  for (const line of text.trim().split("\n").reverse()) {
    if (!line.startsWith('{"timeline"')) continue;
    try {
      return JSON.parse(line).timeline as Timeline;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

const POWER = ["spl", "fppt", "sppt", "stapm"];
const THERMAL = ["thm_core", "thm_gfx", "thm_soc", "prochot"];

/**
 * The timeline as evidence: where the span goes (kernels, launch gaps, host gaps and the kernels around them), what
 * the GPU's clock was held to and why, how much the profiling itself adds, and how much the top kernels vary per call.
 * Each part ends in what it means for the next change. `steps` divides per verify step (decode-like scenarios).
 */
/** Per-kernel witnesses beyond the timeline: static pressure from the compile report, the family's achieved bandwidth. */
export interface Witnesses {
  statics?: Record<string, KernelResources>;
  bw?: Record<string, { family: string; pct: number }>;
  /** Kernel time of the window (the rebuilt statistics' total), for each kernel's share. */
  kernelMs?: number;
  /** Roofline verdicts from static-shape microbenchmarks (lib/roofline.ts), or why there is none. */
  roof?: Record<string, { bench: string; verdict: string; sclkMhz: number } | { error: string }>;
}

/**
 * One verdict for a hot kernel from its witnesses, first that applies: bandwidth, spills, occupancy, per-call imbalance;
 * with static data but no decisive witness, the experiment that would decide.
 */
export function kernelVerdict(k: Timeline["top"][number], r: KernelResources | undefined, bwPct: number | undefined): string | undefined {
  const spread = k.min_us > 0 ? k.max_us / k.min_us : 0;
  if (bwPct !== undefined && bwPct >= 70) return `bandwidth-bound (${bwPct.toFixed(0)}% of the read ceiling): the lever is bytes (format, reuse, fusion), not instructions`;
  if (r?.spills) return `${r.spills} register spill${r.spills > 1 ? "s" : ""}: fix register pressure first`;
  if (r?.occupancyPct !== undefined && r.occupancyPct <= 25) return `occupancy-limited (${r.occupancyPct}%${r.limiter ? `, by ${r.limiter}` : ""}${r.drains ? `, ${r.drains} full drains` : ""}): latency is exposed; test the next occupancy tier or more work per wave`;
  if (spread >= 2 && k.distinct_grids <= 2) return `imbalanced: ${spread.toFixed(1)}x per-call spread on ${k.distinct_grids} grid${k.distinct_grids > 1 ? "s" : ""} is data-dependent (routing, lengths, cache); probe its workgroup timeline (prof/tools/wg_timeline_probe.loom)`;
  if (r) return "no witness decides: run a differential experiment (halve the bytes, or remove the math) or a static-shape microbenchmark with kernel_roofline.py";
  return undefined;
}

export function formatTimeline(t: Timeline, steps?: number, w: Witnesses = {}): string {
  const f1 = (x: number) => x.toFixed(1);
  const per = (x: number, unit: string, digits = 1) => (steps ? `, ${(x / steps).toFixed(digits)}${unit}/step` : "");
  const idlePct = t.span_ms ? (100 * t.idle_ms) / t.span_ms : 0;
  const hostPct = t.span_ms ? (100 * t.host_gaps.total_ms) / t.span_ms : 0;
  const L: string[] = [`timeline (${t.window}): GPU busy ${f1(t.busy_pct)}% of ${f1(t.span_ms)} ms; ${t.dispatches} dispatches${per(t.dispatches, "", 0)}`];
  if (t.dropped_records) L.push(`  WARNING: ${t.dropped_records} profile records were dropped: counts and gaps are incomplete`);
  const pairs = t.host_gaps.pairs.map((p) => `${p.after} -> ${p.before} ${p.count}x ${f1(p.total_ms)} ms`).join("; ");
  L.push(`  idle ${f1(t.idle_ms)} ms (${f1(idlePct)}%): ${f1(t.idle_small_ms)} ms in gaps < ${t.small_gap_us} us (mean gap ${t.mean_gap_us.toFixed(2)} us${per(t.idle_small_ms, " ms", 2)}), ${f1(t.host_gaps.total_ms)} ms in ${t.host_gaps.count} host gaps >= ${t.host_gap_us} us${pairs ? ` (${pairs})` : ""}`);
  L.push(
    idlePct < 5
      ? `  -> device-bound: removing every gap would save at most ${f1(idlePct)}% of the span; the kernels are the lever`
      : `  -> ${f1(idlePct)}% of the span is idle (${f1(hostPct)}% in host gaps): fewer launches, fusion or removing host round-trips can win up to that`,
  );
  const m = t.metrics;
  if (m?.gfxclk_mhz) {
    const thr = Object.entries(m.throttle ?? {});
    const power = thr.filter(([k]) => POWER.includes(k)).map(([k, v]) => `${k} ${v}`);
    const thermal = thr.filter(([k]) => THERMAL.includes(k)).map(([k, v]) => `${k} ${v}`);
    const lim = m.gfx_maxfreq_mhz ? `, limit ${Math.round(m.gfx_maxfreq_mhz.mean)} MHz (${m.gfx_maxfreq_mhz.min}-${m.gfx_maxfreq_mhz.max})` : "";
    const w = m.socket_mw ? `, socket ${f1(m.socket_mw.mean / 1000)} W` : "";
    L.push(`  clocks: gfxclk ${Math.round(m.gfxclk_mhz.mean)} MHz mean (${m.gfxclk_mhz.min}-${m.gfxclk_mhz.max})${lim}${w}; throttle residency: ${thr.length ? thr.map(([k, v]) => `${k} +${v}`).join(", ") : "none"}`);
    if (thermal.length) L.push(`  -> thermal limit (${thermal.join(", ")}): numbers from this run are not comparable with a cool run`);
    else if (power.length) L.push(`  -> power-limited (PPT): fewer bytes or operations per token also raise the clock`);
  } else if (m?.error) L.push(`  clocks: not sampled (${m.error})`);
  if (t.instrumentation_ms !== undefined) L.push(`  profiling adds ~${f1(t.instrumentation_ms)} ms (~2.2 us per dispatch, ${f1(t.span_ms ? (100 * t.instrumentation_ms) / t.span_ms : 0)}% of the span): per-call times under ~20 us are upper bounds`);
  // As the clock verdict above: thermal throttling outranks power (PPT) limits.
  const thr = Object.keys(m?.throttle ?? {});
  const powerLimited = !!m?.gfxclk_mhz && thr.some((k) => POWER.includes(k)) && !thr.some((k) => THERMAL.includes(k));
  for (const k of t.top.slice(0, 4)) {
    const r = w.statics?.[k.name];
    const bw = w.bw?.[k.name];
    const share = w.kernelMs ? ` (${f1((100 * k.total_ms) / w.kernelMs)}% of kernel time)` : "";
    const stat = r ? `; VGPR ${r.vgpr ?? "?"}, occ ${r.occupancyPct ?? "?"}%${r.limiter ? ` (${r.limiter})` : ""}, ${r.drains ?? "?"} drains, ${r.spills ?? 0} spills` : "";
    const fam = bw ? `; family ${bw.family} at ${bw.pct.toFixed(0)}% of the read ceiling` : "";
    L.push(`  ${k.name}${share}: ${k.count} calls, ${f1(k.min_us)}-${f1(k.max_us)} us (mean ${f1(k.mean_us)}), ${k.distinct_grids} grid${k.distinct_grids > 1 ? "s" : ""}${stat}${fam}`);
    const roof = w.roof?.[k.name];
    // A roofline from a microbenchmark is the strongest witness: it measures the roofs the others only suggest.
    const v = roof && "verdict" in roof ? `roofline (${roof.bench} at ${Math.round(roof.sclkMhz)} MHz): ${roof.verdict}` : kernelVerdict(k, r, bw?.pct);
    if (v) L.push(`    -> ${v}${powerLimited ? ` (at a power-limited ${Math.round(m!.gfxclk_mhz!.mean)} MHz)` : ""}`);
    if (roof && "error" in roof) L.push(`    (no roofline: ${roof.error})`);
  }
  if (t.trace) L.push(`  Perfetto trace: ${t.trace} (open in ui.perfetto.dev)`);
  return L.join("\n");
}
