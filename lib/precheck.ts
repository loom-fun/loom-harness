/**
 * Self-contained CPU-only candidate pre-check (Item 3; designed for reuse in both loom-distro and loom-lite).
 *
 * Runs every stage that needs NO GPU — build, byte-identical no-op check, static lint, per-kernel compile reports,
 * and serve-path compile check — against an isolated snapshot in a scratch directory without touching the GPU lock,
 * trial queue, ledger, or state.json.
 */

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { checkBudgets, diffResources, parseCompileReport } from "./kernels.ts";
import { type LoomConfig, fillTemplate } from "./config.ts";
import { type Runner, tailText } from "./exec.ts";
import type { Git } from "./git.ts";
import { lintPackage, newFindings } from "./lint.ts";
import { lintConcurrentPackage } from "./conclint.ts";
import { localEnv, shell } from "./platform.ts";
import { buildEnvSdkMismatch } from "./buildenv.ts";

/** Content hash of a package directory (relative paths and bytes), or undefined if it cannot be read. */
export function hashDir(dir: string): string | undefined {
  try {
    const h = crypto.createHash("sha256");
    const walk = (d: string) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) {
          h.update(path.relative(dir, p).split(path.sep).join("/"));
          h.update("\0");
          h.update(fs.readFileSync(p));
        }
      }
    };
    walk(dir);
    return h.digest("hex");
  } catch {
    return undefined;
  }
}

export interface PrecheckStage {
  name: string;
  ok: boolean;
  seconds: number;
  detail?: string;
}

export interface PrecheckResult {
  ok: boolean;
  stages: PrecheckStage[];
  summary: string;
}

export interface PrecheckOpts {
  cfg: LoomConfig;
  run: Runner;
  git: Git;
  /** Merged env knobs (champion env + candidate overrides). */
  env: Record<string, string>;
  /** Optional champion package path + hash for no-op, lint diff and kernel-report comparison. */
  champion?: { label: string; pkg?: string; pkgHash?: string };
  /** Declared kernels to compile-check against cfg.budgets. */
  kernels?: string[];
  now?: () => number;
}

/**
 * List exported `kernel.def` / `template.def` symbol names in all `.loom` files inside `pkgDir`.
 * Returns `undefined` when no `.loom` files exist in `pkgDir` (e.g. non-Loom or mock packages).
 */
export function listPackageKernels(pkgDir: string): Set<string> | undefined {
  if (!pkgDir || !fs.existsSync(pkgDir)) return undefined;
  const loomFiles: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && e.name.endsWith(".loom")) loomFiles.push(p);
    }
  };
  try {
    walk(pkgDir);
  } catch {
    return undefined;
  }
  if (!loomFiles.length) return undefined;
  const names = new Set<string>();
  for (const f of loomFiles) {
    let text = "";
    try {
      text = fs.readFileSync(f, "utf-8");
    } catch {
      continue;
    }
    for (const raw of text.split("\n")) {
      const head = raw.replace(/\r$/, "").replace(/\s*\/\/.*$/, "");
      if (!/^(kernel|template)\.def\b/.test(head)) continue;
      const own = [...head.matchAll(/@([\w.$-]+)\(/g)].at(-1);
      if (own?.[1]) names.add(own[1]);
    }
  }
  return names;
}

function editDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: n + 1 }, (_, j) => j);
  for (let i = 1; i <= m; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[n];
}

/**
 * Rung-0 pre-compile symbol check (KernelBrain §5.2, Shuai Che & Gang Peng, arXiv:2608.02611):
 * verifies every declared `input.kernels` entry exists in the built package's `.loom` definitions before
 * invoking `commands.compile`, rejecting typos immediately with nearest-match suggestions.
 */
export function validateKernelSymbols(
  pkgDir: string,
  kernels?: string[],
): { ok: boolean; missing: string[]; suggestions: Record<string, string[]>; detail?: string } {
  if (!kernels?.length) return { ok: true, missing: [], suggestions: {} };
  const defined = listPackageKernels(pkgDir);
  if (!defined || defined.size === 0) return { ok: true, missing: [], suggestions: {} };
  const all = [...defined];
  const missing: string[] = [];
  const suggestions: Record<string, string[]> = {};
  for (const k of kernels) {
    if (defined.has(k)) continue;
    missing.push(k);
    const low = k.toLowerCase();
    const ranked = all
      .map((cand) => {
        const cl = cand.toLowerCase();
        const sub = cl.includes(low) || low.includes(cl) ? -10 : 0;
        return { cand, score: sub + editDistance(low, cl) };
      })
      .sort((a, b) => a.score - b.score)
      .slice(0, 3)
      .map((x) => x.cand);
    suggestions[k] = ranked;
  }
  if (!missing.length) return { ok: true, missing: [], suggestions: {} };
  const parts = missing.map((k) => `${k}${suggestions[k]?.length ? ` (did you mean: ${suggestions[k].join(", ")}?)` : ""}`);
  return {
    ok: false,
    missing,
    suggestions,
    detail: `unknown kernel symbol(s) in built .loom package (rejected before compile): ${parts.join("; ")}`,
  };
}

/** Run the configured serve-path compile check (CPU-only) on a built package. */
export async function runServeCheck(
  run: Runner,
  cfg: LoomConfig,
  vars: Record<string, string>,
  env: Record<string, string>,
): Promise<{ ok: boolean; detail?: string; full?: string }> {
  const tpl = cfg.commands.serveCheck;
  if (!tpl) return { ok: true };
  const r = await run(...shell(fillTemplate(tpl, vars)), {
    cwd: cfg.workspace,
    env,
    timeoutMs: 600_000,
    reapOnExit: true,
    memoryMax: cfg.jobs?.memoryMaxGB,
  });
  return {
    ok: r.code === 0,
    detail: r.code === 0 ? undefined : tailText(r.stderr || r.stdout, 500),
    full: r.stdout + r.stderr,
  };
}

/**
 * Synchronous pre-submit check of the current working tree: exports a scratch snapshot and runs
 * build -> no-op -> lint -> kernels -> serve-check on CPU with zero GPU lock or state mutation.
 */
export async function precheckCandidate(opts: PrecheckOpts): Promise<PrecheckResult> {
  const { cfg, run, git, env, champion } = opts;
  const now = opts.now ?? Date.now;
  const stages: PrecheckStage[] = [];
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "loom-check-"));
  const src = path.join(tmpRoot, "src");
  const pkg = path.join(tmpRoot, "pkg");
  const scratchRef = `refs/loom-distro/check-${process.pid}-${Date.now().toString(36)}`;
  const cmdEnv = { ...localEnv(cfg), ...env };
  const runTpl = (tpl: string, extra: Record<string, string> = {}) =>
    run(...shell(fillTemplate(tpl, { ...vars, ...extra })), {
      cwd: cfg.workspace,
      env: cmdEnv,
      timeoutMs: 600_000,
      reapOnExit: true,
      memoryMax: cfg.jobs?.memoryMaxGB,
    });
  const vars: Record<string, string> = {
    label: "check",
    pkg,
    src,
    workspace: cfg.workspace,
    python: cfg.python,
    venv: cfg.venv,
    skills: cfg.skillsDir,
    hash: "check",
  };
  const step = async (name: string, fn: () => Promise<{ ok: boolean; detail?: string }>): Promise<boolean> => {
    const t0 = now();
    const r = await fn();
    stages.push({ name, ok: r.ok, seconds: (now() - t0) / 1000, ...(r.detail ? { detail: r.detail } : {}) });
    return r.ok;
  };
  const fmt = (ok: boolean, failStage?: string) => {
    const lines = stages.map((s) => `  ${s.name}: ${s.ok ? "PASS" : "FAIL"} (${s.seconds.toFixed(1)}s)${s.detail ? ` — ${s.detail}` : ""}`);
    return `${ok ? "Pre-check PASS" : `Pre-check FAIL at ${failStage}`} (CPU-only, no GPU or queue touched):\n${lines.join("\n")}`;
  };

  try {
    const commit = await git.snapshot(scratchRef, "loom_check scratch snapshot");
    await git.exportTo(commit, src);

    if (cfg.commands.build) {
      const ok = await step("build", async () => {
        const envErr = buildEnvSdkMismatch(cfg);
        if (envErr) return { ok: false, detail: envErr };
        const r = await runTpl(cfg.commands.build!);
        return { ok: r.code === 0, detail: r.code === 0 ? undefined : tailText(r.stderr || r.stdout, 500) };
      });
      if (!ok) return { ok: false, stages, summary: fmt(false, "build") };

      const pkgHash = hashDir(pkg);
      const champHash = champion ? (champion.pkgHash ?? (champion.pkg && fs.existsSync(champion.pkg) ? hashDir(champion.pkg) : undefined)) : undefined;
      if (pkgHash && champHash === pkgHash) {
        stages.push({ name: "no-op", ok: false, seconds: 0, detail: "built package is byte-identical to champion's" });
        return { ok: false, stages, summary: fmt(false, "no-op") };
      }
    }

    if (cfg.quality.lint && cfg.commands.build) {
      const ok = await step("lint", async () => {
        if (cfg.commands.lint) {
          const r = await runTpl(cfg.commands.lint, { champion: champion?.pkg ?? "none" });
          return { ok: r.code === 0, detail: r.code === 0 ? undefined : tailText(r.stdout + r.stderr, 600) };
        }
        try {
          const lopts = { exactKernels: String(cfg.quality.exactKernels ?? ""), twins: Array.isArray(cfg.quality.twins) ? cfg.quality.twins : [] };
          const found = lintPackage(pkg, lopts);
          if (!found) return { ok: true, detail: "no program/*.loom to lint" };
          const champLint = champion?.pkg && fs.existsSync(champion.pkg) ? lintPackage(champion.pkg, lopts) : undefined;
          if (!champLint) return { ok: true, detail: `${found.length} finding(s) (no champion package to diff)` };
          const fresh = newFindings(found, champLint);
          if (!fresh.length) return { ok: true, detail: "no new findings" };
          return { ok: false, detail: `${fresh.length} new: ${fresh.slice(0, 3).map((f) => f.text).join("; ")}` };
        } catch (e) {
          return { ok: true, detail: `lint skipped: ${(e as Error).message.slice(0, 200)}` };
        }
      });
      if (!ok) return { ok: false, stages, summary: fmt(false, "lint") };
    }

    if (cfg.quality.concLint && cfg.commands.build) {
      const ok = await step("conc-lint", async () => {
        const r = lintConcurrentPackage(pkg);
        return {
          ok: r.ok,
          detail: r.ok
            ? `0 hazards across ${r.blocks} concurrent block(s)`
            : `${r.hazards.length} hazard(s): ${r.hazards.slice(0, 5).map((h) => h.detail).join("; ")}`,
        };
      });
      if (!ok) return { ok: false, stages, summary: fmt(false, "conc-lint") };
    }

    if (cfg.commands.compile && opts.kernels?.length) {
      const ok = await step("kernels", async () => {
        const sym = validateKernelSymbols(pkg, opts.kernels);
        if (!sym.ok) return { ok: false, detail: sym.detail };
        const bad: string[] = [];
        const lines: string[] = [];
        for (const k of opts.kernels!) {
          const report = path.join(tmpRoot, `report-${k}.json`);
          const r = await runTpl(cfg.commands.compile!, { kernel: k, report });
          if (r.code !== 0) return { ok: false, detail: `compile ${k} failed: ${tailText(r.stderr || r.stdout, 400)}` };
          let res;
          try {
            res = parseCompileReport(JSON.parse(fs.readFileSync(report, "utf-8")), k);
          } catch {
            return { ok: false, detail: `no compile report for ${k}` };
          }
          let prev;
          if (champion?.pkg && fs.existsSync(champion.pkg)) {
            const cRep = path.join(tmpRoot, `champ-${k}.json`);
            const cr = await runTpl(cfg.commands.compile!, { kernel: k, report: cRep, pkg: champion.pkg });
            if (cr.code === 0) {
              try {
                prev = parseCompileReport(JSON.parse(fs.readFileSync(cRep, "utf-8")), k);
              } catch {
                // ignore
              }
            }
          }
          bad.push(...checkBudgets(k, res, cfg.budgets, prev));
          lines.push(`${k}${prev ? "" : " (new)"}: ${diffResources(prev, res)}`);
        }
        return { ok: bad.length === 0, detail: bad.length ? bad.join("; ") : lines.join("; ").slice(0, 400) };
      });
      if (!ok) return { ok: false, stages, summary: fmt(false, "kernels") };
    }

    if (cfg.commands.serveCheck && cfg.commands.build) {
      const ok = await step("serve-check", async () => runServeCheck(run, cfg, vars, cmdEnv));
      if (!ok) return { ok: false, stages, summary: fmt(false, "serve-check") };
    }

    return { ok: true, stages, summary: fmt(true) };
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    await run("git", ["update-ref", "-d", scratchRef], { cwd: cfg.workspace }).catch(() => undefined);
  }
}
