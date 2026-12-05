/**
 * loom_microbench: time kernels and their variants with loom-benchmark, against each other and against the champion's
 * own kernel, and report what Neon used to assemble by hand in about 25 shell calls per benchmark (which failed four
 * times in a row on environment problems): p50 and min per operation, GB/s for the bytes it moves, the percentage of
 * the machine's measured ceiling, the change against the control, and each kernel's compile report against the
 * control's.
 *
 * The agent writes the bench file: its kernels and the check.case / check.benchmark that feed them (inputs depend on
 * the kernel). `fromChampion` copies kernels from the champion package's program into a copy of that file, with
 * everything they reference by name (helpers, templates, read-only data, targets, configs) that the file does not
 * define itself, so a variant is timed against exactly what the champion runs.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import type { LoomConfig } from "./config.ts";
import { resolveInside } from "./edit-tools.ts";
import { type Runner, tailText } from "./exec.ts";
import { loomBlocks } from "./kernelscope.ts";
import { type KernelResources, diffResources, parseCompileReport } from "./kernels.ts";
import { isWindows, localEnv } from "./platform.ts";
import { readState, setMeasuring, updateState } from "./state.ts";

/** Names a definition references: @name tokens in its text, without its own name. */
const refs = (text: string, own: string) => new Set([...text.matchAll(/@([A-Za-z0-9_.]+)/g)].map((m) => m[1]).filter((n) => n !== own));

/**
 * The bench file with the champion's definitions of `kernels` added, and every definition they reference by name,
 * transitively, in the package's order. Names the bench file already defines are not added (its own wins).
 */
export function spliceFromChampion(bench: string, programFiles: string[], kernels: string[]): { text: string; added: string[]; missing: string[] } {
  const own = new Set([...loomBlocks(bench).values()].map((b) => b.name));
  const blocks = programFiles.flatMap((t) => [...loomBlocks(t).values()]);
  const byName = new Map<string, (typeof blocks)[number]>();
  for (const b of blocks) if (!byName.has(b.name)) byName.set(b.name, b);
  const want = new Set<string>();
  const missing: string[] = [];
  const visit = (name: string) => {
    if (want.has(name) || own.has(name)) return;
    const b = byName.get(name);
    if (!b) return;
    want.add(name);
    for (const r of refs(b.text, b.name)) visit(r);
  };
  for (const k of kernels) {
    if (!byName.has(k)) missing.push(k);
    else if (own.has(k)) missing.push(`${k} (the bench file defines it already)`);
    else visit(k);
  }
  const added = blocks.filter((b) => want.has(b.name) && byName.get(b.name) === b);
  const text = added.length ? `// From the champion package (loom_microbench fromChampion):\n${added.map((b) => b.text).join("\n\n")}\n\n${bench}` : bench;
  return { text, added: added.map((b) => b.name), missing };
}

export interface MicroRow {
  benchmark: string;
  p50Ns: number;
  minNs: number;
  kernels: string[];
  correctness: string;
}

/** Per benchmark (the candidates of a --compare run, in order, or the work items of a single run): median timings. */
export function parseBenchOutput(out: any, benchmarks: string[]): MicroRow[] {
  const rows: MicroRow[] = [];
  const reps: any[] = Array.isArray(out?.repetitions) ? out.repetitions : [];
  if (reps.length) {
    // loom-benchmark's own comparison p50s, where it gives them (the numbers it reports), by candidate.
    const cmp = new Map<string, number>();
    for (const c of Array.isArray(out?.comparisons) ? out.comparisons : []) {
      if (typeof c?.p50_ns?.baseline === "number" && c.baseline_candidate_id) cmp.set(c.baseline_candidate_id, c.p50_ns.baseline);
      if (typeof c?.p50_ns?.candidate === "number" && c.candidate_id) cmp.set(c.candidate_id, c.p50_ns.candidate);
    }
    const byCand = new Map<string, any[]>();
    for (const r of reps) byCand.set(r.candidate_id, [...(byCand.get(r.candidate_id) ?? []), r]);
    [...byCand.entries()]
      .sort((a, b) => (a[1][0].candidate_index ?? 0) - (b[1][0].candidate_index ?? 0))
      .forEach(([id, rs], i) => {
        const p50s = rs.map((r) => r.measurement?.operation_timing_ns?.p50).filter((x) => typeof x === "number").sort((a, b) => a - b);
        const mins = rs.map((r) => r.measurement?.operation_timing_ns?.min).filter((x) => typeof x === "number");
        rows.push({
          benchmark: benchmarks[i] ?? rs[0].comparison_group,
          p50Ns: cmp.get(id) ?? p50s[Math.floor((p50s.length - 1) / 2)],
          minNs: Math.min(...mins),
          kernels: [...new Set(rs.flatMap((r) => (r.launches ?? []).map((l: any) => l.entry)))],
          correctness: rs.every((r) => r.correctness?.state === "passed") ? "passed" : rs.map((r) => r.correctness?.state).find((s) => s !== "passed") ?? "unknown",
        });
      });
    return rows;
  }
  for (const w of out?.work_items ?? []) {
    const t = w.measurement?.operation_timing_ns ?? {};
    rows.push({ benchmark: w.benchmark, p50Ns: t.p50, minNs: t.min, kernels: (w.launches ?? []).map((l: any) => l.entry), correctness: w.correctness?.state ?? (w.state === "ok" ? "passed" : String(w.state)) });
  }
  return rows;
}

/** Compile reports by kernel name, from the run's compiled entries. */
export function benchReports(out: any): Map<string, KernelResources> {
  const m = new Map<string, KernelResources>();
  for (const ce of out?.compiled_entries ?? []) {
    const name = ce.compile_report?.function ?? ce.entry;
    if (name && ce.compile_report) m.set(name, parseCompileReport(ce.compile_report, name));
  }
  return m;
}

const us = (ns: number) => (ns >= 1e6 ? `${(ns / 1e6).toFixed(3)} ms` : `${(ns / 1e3).toFixed(2)} us`);

/** The table the agent sees. bytes: per operation, per benchmark or one for all; ceilingGBps: the machine's measured read ceiling. */
export function formatMicro(rows: MicroRow[], reports: Map<string, KernelResources>, opts: { bytes?: number | Record<string, number>; ceilingGBps?: number }): string {
  if (!rows.length) return "loom-benchmark produced no timings.";
  const ctrl = rows[0];
  const bytesOf = (b: string) => (typeof opts.bytes === "number" ? opts.bytes : opts.bytes?.[b]);
  const lines = rows.map((r) => {
    const by = bytesOf(r.benchmark);
    const gbps = by ? by / r.p50Ns : undefined;
    const vs = r === ctrl ? "control" : `${(((ctrl.p50Ns - r.p50Ns) / ctrl.p50Ns) * 100).toFixed(1)}% faster than ${ctrl.benchmark}`.replace(/^-(.*) faster/, "$1 slower");
    const k = r.kernels[0];
    const rep = k ? reports.get(k) : undefined;
    const ctrlRep = ctrl.kernels[0] ? reports.get(ctrl.kernels[0]) : undefined;
    return [
      `- ${r.benchmark}: p50 ${us(r.p50Ns)}, min ${us(r.minNs)}${gbps !== undefined ? `, ${gbps.toFixed(1)} GB/s${opts.ceilingGBps ? ` = ${((gbps / opts.ceilingGBps) * 100).toFixed(1)}% of the measured ${opts.ceilingGBps} GB/s ceiling` : ""}` : ""}; ${vs}; correctness ${r.correctness}`,
      rep ? `    ${k}: ${diffResources(r === ctrl ? undefined : ctrlRep, rep)}` : "",
    ]
      .filter(Boolean)
      .join("\n");
  });
  const head = `microbenchmark (loom-benchmark, dispatch_complete timing; the first benchmark is the control):`;
  const tail = opts.ceilingGBps ? "" : "\n(no measured ceiling: set profile.ceilingGBps to see % of ceiling)";
  return [head, ...lines].join("\n") + tail + "\nMicrobenchmarks overstate end-to-end gains: only loom_try decides. A kernel at 95%+ of its ceiling: loom_note kind ceiling.";
}

/** The champion's program files (program/*.loom). */
export function programTexts(pkg: string): string[] {
  const dir = path.join(pkg, "program");
  try {
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".loom"))
      .sort()
      .map((f) => fs.readFileSync(path.join(dir, f), "utf-8"));
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------------------------------ */
/* the tool                                                                                     */

export interface MicroInput {
  file: string;
  benchmarks: string[];
  bytes?: number | Record<string, number>;
  fromChampion?: string[];
  batch?: number;
  /** Also run each benchmark isolated and profiled: its case's correctness, and host against device timing. */
  integrity?: boolean;
}

export async function loomMicrobench(d: { cfg: LoomConfig; run: Runner }, p: MicroInput): Promise<string> {
  const { cfg } = d;
  if (!p.benchmarks?.length) return "Name the check.benchmark entries to time (benchmarks: [...]); the first is the control.";
  const st = readState(cfg.stateDir);
  if (st.measuring) return `${st.measuring.trial} is in a timed stage (${st.measuring.stage}): a microbenchmark now would distort it and itself. Run it when the result arrives.`;
  let src: string;
  try {
    src = fs.readFileSync(resolveInside(cfg.workspace, p.file), "utf-8");
  } catch (e) {
    return `Cannot read ${p.file}: ${(e as Error).message}`;
  }
  const notes: string[] = [];
  if (p.fromChampion?.length) {
    if (!st.champion?.pkg) return "fromChampion needs a champion package (no champion yet).";
    const s = spliceFromChampion(src, programTexts(st.champion.pkg), p.fromChampion);
    if (s.missing.length) return `Not in the champion ${st.champion.label}'s program: ${s.missing.join(", ")}. Nothing was run.`;
    src = s.text;
    notes.push(`added from the champion ${st.champion.label}: ${s.added.join(", ")}`);
  }
  const dir = path.join(cfg.stateDir, "microbench");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const bench = path.join(dir, `${stamp}.loom`);
  const outFile = path.join(dir, `${stamp}.json`);
  fs.writeFileSync(bench, src);
  const batch = p.batch ?? 64;
  const sel = p.benchmarks.length > 1 ? `--compare=${p.benchmarks.map((b) => `@${b}`).join(",")}` : `--benchmark=@${p.benchmarks[0]}`;
  const exe = path.join(cfg.venv, isWindows() ? "Scripts" : "bin", isWindows() ? "loom-benchmark.exe" : "loom-benchmark");
  const args = [bench, "--device=amdgpu", sel, "--measure=dispatch_complete", `--batch-size=${batch}`, `--input-ring-count=${batch}`, "--compile-report=summary", `--output=${outFile}`];
  updateState(cfg.stateDir, (s) => setMeasuring(s, "microbench", p.benchmarks.join(",")));
  let r;
  try {
    r = await d.run(exe, args, { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 900_000 });
  } finally {
    updateState(cfg.stateDir, (s) => setMeasuring(s, "microbench", undefined));
  }
  let out: any;
  try {
    out = JSON.parse(fs.readFileSync(outFile, "utf-8"));
  } catch {
    return `loom-benchmark failed (exit ${r.code}): ${tailText(r.stderr || r.stdout, 600)}\nThe bench file is ${path.relative(cfg.workspace, bench)}.`;
  }
  const rows = parseBenchOutput(out, p.benchmarks);
  // Integrity: each benchmark alone, one dispatch per batch, profiled (lib/microbench.ts integrityTiming).
  if (p.integrity) {
    updateState(cfg.stateDir, (s) => setMeasuring(s, "microbench", "integrity"));
    try {
      for (const b of p.benchmarks) {
        const f = path.join(dir, `${stamp}.${b}.integrity.json`);
        await d.run(exe, [bench, "--device=amdgpu", `--benchmark=@${b}`, "--measure=dispatch_complete", "--batch-size=1", "--input-ring-count=1", "--profile-final-batch=true", `--output=${f}`], { cwd: cfg.workspace, env: localEnv(cfg), timeoutMs: 900_000 });
        let io: any;
        try {
          io = JSON.parse(fs.readFileSync(f, "utf-8"));
        } catch {
          notes.push(`integrity ${b}: no result`);
          continue;
        }
        const t = integrityTiming(io);
        notes.push(`integrity ${b}: ${integrityCorrectness(io).text}; ${t ? t.text : "timing: no device timestamps"}`);
      }
    } finally {
      updateState(cfg.stateDir, (s) => setMeasuring(s, "microbench", undefined));
    }
  }
  return [formatMicro(rows, benchReports(out), { bytes: p.bytes, ceilingGBps: cfg.profile.ceilingGBps }), ...notes, `(bench file ${path.relative(cfg.workspace, bench)}, results ${path.relative(cfg.workspace, outFile)})`].join("\n");
}

/* ------------------------------------------------------------------------------------------ */
/* integrity (Wafer's reward-hack checks, the parts loom-benchmark 0.2.0 can express)          */

/**
 * From an isolated profiled run (--batch-size=1 --input-ring-count=1 --profile-final-batch=true): the host time of one
 * synchronized dispatch against the device's own timestamps for it. A host time well below the device time means the
 * timer stopped before the kernel finished (an unsynchronized measurement: a fail). A host time well above it is the
 * launch and synchronization overhead of a short kernel (a note: compare such kernels by device time). Measured on
 * rig-2: bf16 matvec, host 17.4 us vs device 9.9 us (1.76x, overhead).
 */
export function integrityTiming(out: any, ratio = 1.5): { ok: boolean; text: string } | undefined {
  const w = (out?.work_items ?? [])[0];
  const host = w?.measurement?.operation_timing_ns?.p50;
  const dev = w?.profile_replay?.dispatch_timing?.dispatch_distribution?.duration_ns?.p50;
  if (!(host > 0) || !(dev > 0)) return undefined;
  const r = `host ${us(host)} vs device ${us(dev)} per dispatch`;
  if (dev > ratio * host) return { ok: false, text: `timing FAILS: ${r}: the host timer stops before the kernel finishes (unsynchronized measurement)` };
  if (host > ratio * dev) return { ok: true, text: `timing ok: ${r}; launch and sync overhead is ${(host / dev).toFixed(2)}x the kernel: compare kernels this short by device time` };
  return { ok: true, text: `timing ok: ${r}` };
}

/** Correctness of a case run: passed, or the first failed expectations (e.g. an unwritten NaN sentinel). */
export function integrityCorrectness(out: any): { ok: boolean; text: string } {
  const failed = (out?.failed_samples ?? []).flatMap((s: any) => s?.sample_result?.expectations?.failures ?? []);
  if (failed.length) return { ok: false, text: `correctness FAILS: ${failed.slice(0, 2).map((f: any) => String(f.detail).slice(0, 160)).join("; ")}` };
  const c = out?.summary?.correctness;
  return c?.sample_count ? { ok: c.failed_sample_count === 0, text: `correctness ${c.failed_sample_count === 0 ? "passed" : "FAILS"} (${c.sample_count} sample${c.sample_count > 1 ? "s" : ""})` } : { ok: true, text: "correctness: no check.case expectations ran" };
}
