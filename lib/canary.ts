/**
 * Daily harness canary trials (Prevention Part 3 / GENERALIZE.md):
 * runs 3 synthetic deterministic trials in an isolated temp workspace (zero GPU, zero HF, zero live-workspace impact)
 * with known ground-truth answers to catch silent harness regressions (like auto-rebase no-ops or broken confirm rules):
 *   1. `no-op`            — identical build must be flagged & rejected at no-op;
 *   2. `known-win` (+15%) — clear win (exercising confirmCheck) must be kept;
 *   3. `known-regression` — clear -10% regression must be rejected as worse.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type LoomConfig, resolveConfig } from "./config.ts";
import { emitEvent } from "./events.ts";
import { type Runner, defaultRunner } from "./exec.ts";
import { Git } from "./git.ts";
import type { Probe } from "./gpu.ts";
import { Ledger } from "./ledger.ts";

export interface CanaryCaseResult {
  name: "no-op" | "known-win" | "known-regression";
  ok: boolean;
  expected: string;
  actual: string;
  detail?: string;
}

export interface CanaryReport {
  at: string;
  ok: boolean;
  seconds: number;
  cases: CanaryCaseResult[];
}

const canaryPath = (stateDir: string) => path.join(stateDir, "canary.json");

export function readCanary(stateDir: string): CanaryReport | undefined {
  try {
    return JSON.parse(fs.readFileSync(canaryPath(stateDir), "utf-8"));
  } catch {
    return undefined;
  }
}

/** True when no canary has run yet or the last run is older than `intervalH` hours (default 24 h). */
export function canaryDue(stateDir: string, intervalH = 24, now = Date.now()): boolean {
  const prev = readCanary(stateDir);
  if (!prev?.at) return true;
  const ageMs = now - Date.parse(prev.at);
  return !Number.isFinite(ageMs) || ageMs >= intervalH * 3_600_000;
}

const quietProbe: Probe = {
  procs: async () => [],
  busy: () => [0],
  tempC: () => 45,
  exists: () => false,
  memAvailableBytes: () => 100 * 2 ** 30,
};

/**
 * Run all 3 deterministic harness canaries in a scratch temp repo (zero GPU, zero HF).
 * Takes a `runTrialFn` hook (defaulting to `loomTry` lazily imported so `lib/canary.ts` keeps a clean leaf boundary
 * when imported for `canaryDue` / `readCanary`).
 */
export async function runCanaries(opts: {
  /** Optional host workspace config to record `<stateDir>/canary.json` and emit an `infra` event on failure. */
  hostCfg?: Pick<LoomConfig, "stateDir" | "supervise">;
  run?: Runner;
  now?: () => number;
  /** Injectable trial executor for tests or loom-lite reuse. */
  execTrial?: (deps: any, input: any) => Promise<{ status: string; cause?: string; summary: string }>;
} = {}): Promise<CanaryReport> {
  const run = opts.run ?? defaultRunner;
  const now = opts.now ?? Date.now;
  const execTrial = opts.execTrial ?? (await import("./trial.ts")).loomTry;
  const t0 = now();
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), "loom-canary-"));
  const cases: CanaryCaseResult[] = [];

  try {
    await run("git", ["init", "-q"], { cwd: ws });
    await run("git", ["config", "user.email", "canary@loom.local"], { cwd: ws });
    await run("git", ["config", "user.name", "loom-canary"], { cwd: ws });
    fs.writeFileSync(path.join(ws, "kernel.py"), "v = 0\n");

    const build = 'mkdir -p {pkg} && cp {src}/kernel.py {pkg}/kernel.py && echo "{\\"dec_tps\\": ${TPS:-100}}" > {pkg}/m.json';
    const raw = {
      workspace: ".",
      thermal: { maxStartC: 90, timeoutS: 10 },
      measure: { looks: [3], confirm: { ceilingPct: 10, rounds: 4, agreePct: 25, absTolPp: 2 } },
      commands: { build, perf: "cat {pkg}/m.json" },
    };
    fs.writeFileSync(path.join(ws, "loom-distro.json"), JSON.stringify(raw));
    const cfg = resolveConfig(raw, { cwd: ws });
    const git = new Git(run, ws, cfg.source);
    await git.commitAll("init");
    await git.excludeLocally(".loom-distro");
    fs.appendFileSync(path.join(ws, ".git", "info", "exclude"), "loom-distro.json\n");
    const ledger = new Ledger(cfg.ledgerPath);
    const deps = { cfg, run, ledger, git, probe: quietProbe, sleep: async () => {}, now };

    // Baseline champion (TPS = 100).
    const base = await execTrial(deps, { lever: "canary baseline", env: { TPS: "100" } });
    if (base.status !== "baseline") {
      throw new Error(`canary baseline failed: ${base.status} (${base.summary})`);
    }

    // 1. No-op canary: edit comment/unused file outside built package (identical built pkg) -> must be rejected at no-op!
    fs.writeFileSync(path.join(ws, "ignored.py"), "# not copied into pkg\n");
    const rNoop = await execTrial(deps, { lever: "canary no-op", env: { TPS: "100" } });
    const noopOk = rNoop.status === "rejected" && /no-op/i.test(rNoop.cause ?? rNoop.summary);
    cases.push({
      name: "no-op",
      ok: noopOk,
      expected: "rejected (no-op)",
      actual: `${rNoop.status}${rNoop.cause ? ` (${rNoop.cause.slice(0, 80)})` : ""}`,
    });

    // 2. Known-win canary (+15%): exercises perf + confirmCheck -> must be kept!
    fs.writeFileSync(path.join(ws, "kernel.py"), "v = 1\n");
    const rWin = await execTrial(deps, { lever: "canary known win +15%", env: { TPS: "115" } });
    const winOk = rWin.status === "kept";
    cases.push({
      name: "known-win",
      ok: winOk,
      expected: "kept",
      actual: `${rWin.status}${rWin.cause ? ` (${rWin.cause.slice(0, 80)})` : ""}`,
    });

    // 3. Known-regression canary (-13% vs 115) -> must be rejected as worse!
    fs.writeFileSync(path.join(ws, "kernel.py"), "v = 2\n");
    const rReg = await execTrial(deps, { lever: "canary known regression -13%", env: { TPS: "100" } });
    const regOk = rReg.status === "rejected" && /worse/i.test(rReg.summary);
    cases.push({
      name: "known-regression",
      ok: regOk,
      expected: "rejected (worse)",
      actual: `${rReg.status}${rReg.cause ? ` (${rReg.cause.slice(0, 80)})` : ""}`,
    });
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }

  const report: CanaryReport = {
    at: new Date(now()).toISOString(),
    ok: cases.every((c) => c.ok),
    seconds: Number(((now() - t0) / 1000).toFixed(2)),
    cases,
  };
  if (opts.hostCfg) {
    fs.mkdirSync(opts.hostCfg.stateDir, { recursive: true });
    fs.writeFileSync(canaryPath(opts.hostCfg.stateDir), JSON.stringify(report, null, 2) + "\n");
    if (!report.ok) {
      const bad = cases.filter((c) => !c.ok).map((c) => `${c.name}: expected ${c.expected}, got ${c.actual}`).join("; ");
      emitEvent(opts.hostCfg, "infra", `harness canary FAILED: ${bad}`, { canary: report });
    }
  }
  return report;
}
