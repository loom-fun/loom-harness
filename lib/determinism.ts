/**
 * Promotion-batch determinism suite (Prevention Part 2; coordinates with quality_audit_20261130/PROPOSAL.md T3/P3/P5/P8).
 * Self-contained, directly importable by both loom-distro and loom-lite.
 *
 * Runs up to 4 zero-tolerance bitwise identity arms against a candidate package via configured loom-skills scripts
 * (`commands.determinism`):
 *   1. `serial-diff`      — concurrency-off serial-reference build (e.g. INK_CMD_CONC=0 MOE_CONCURRENT=0) vs normal
 *                           build, bitwise on fixed boundary-crossing prompts (P8);
 *   2. `dirty-server`     — fresh vs same server immediately after unrelated long/cancelled/concurrent traffic (T3/P3);
 *   3. `prefix-cache-off` — fresh server with prefix_cache_capacity=0 vs fresh (T3 arm 3);
 *   4. `repeat-run`       — repeated identical prompts in permuted order on the same server (P5).
 *
 * Principle 1 of PROPOSAL.md: identities are zero-tolerance, and "CANNOT" / "INCONCLUSIVE" is never PASS.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { type LoomConfig, fillTemplate } from "./config.ts";
import { type Runner, lastJson, tailText } from "./exec.ts";
import { localEnv, shell } from "./platform.ts";

export type DeterminismArm = "serial-diff" | "dirty-server" | "prefix-cache-off" | "repeat-run";

export const ALL_DETERMINISM_ARMS: DeterminismArm[] = ["serial-diff", "dirty-server", "prefix-cache-off", "repeat-run"];

export interface DeterminismConfig {
  enabled: boolean;
  arms: DeterminismArm[];
  /** Env overrides used to build the slower concurrency-off serial reference package for `serial-diff`. */
  serialEnv: Record<string, string>;
}

export const DEFAULT_DETERMINISM_CONFIG: DeterminismConfig = {
  enabled: false,
  arms: [...ALL_DETERMINISM_ARMS],
  serialEnv: { INK_CMD_CONC: "0", MOE_CONCURRENT: "0" },
};

export interface DeterminismArmResult {
  arm: DeterminismArm;
  ok: boolean;
  verdict: "PASS" | "FAIL" | "CANNOT";
  seconds: number;
  detail?: string;
}

export interface DeterminismSuiteResult {
  ok: boolean;
  arms: DeterminismArmResult[];
  summary: string;
}

/** True if added source lines touch `command.concurrent` (triggers per-trial P8 serial-diff check when enabled). */
export function diffTouchesConcurrent(addedLines: string[]): boolean {
  return addedLines.some((l) => /\bcommand\.concurrent\b/.test(l));
}

/**
 * Run the promotion-batch determinism suite on a candidate package (`pkg` / `src`).
 * Builds a temporary serial-reference package when `serial-diff` is included and `{serialPkg}` is used.
 */
export async function runDeterminismSuite(opts: {
  cfg: LoomConfig;
  run: Runner;
  pkg: string;
  src: string;
  label: string;
  env?: Record<string, string>;
  arms?: DeterminismArm[];
  now?: () => number;
}): Promise<DeterminismSuiteResult> {
  const { cfg, run, pkg, src, label } = opts;
  const now = opts.now ?? Date.now;
  const detCfg = cfg.quality.determinism ?? DEFAULT_DETERMINISM_CONFIG;
  const tpl = cfg.commands.determinism;
  if (!tpl) {
    return { ok: false, arms: [], summary: "determinism suite CANNOT run: commands.determinism is not configured" };
  }
  const arms = opts.arms?.length ? opts.arms : (detCfg.arms?.length ? detCfg.arms : ALL_DETERMINISM_ARMS);
  const baseEnv = { ...localEnv(cfg), ...(opts.env ?? {}) };
  const results: DeterminismArmResult[] = [];
  let serialTmp: string | undefined;
  let serialPkg = "";

  try {
    // Build concurrency-off serial reference package once if `serial-diff` is requested and template uses {serialPkg}.
    if (arms.includes("serial-diff") && tpl.includes("{serialPkg}") && cfg.commands.build) {
      serialTmp = fs.mkdtempSync(path.join(os.tmpdir(), "loom-serial-ref-"));
      serialPkg = path.join(serialTmp, "pkg_serial");
      const serialVars = {
        label: `${label}-serial`,
        pkg: serialPkg,
        src,
        workspace: cfg.workspace,
        python: cfg.python,
        venv: cfg.venv,
        skills: cfg.skillsDir,
        hash: `${label}-serial`,
      };
      const serialEnv = { ...baseEnv, ...(detCfg.serialEnv ?? DEFAULT_DETERMINISM_CONFIG.serialEnv) };
      const t0 = now();
      const br = await run(...shell(fillTemplate(cfg.commands.build, serialVars)), {
        cwd: cfg.workspace,
        env: serialEnv,
        timeoutMs: 600_000,
        reapOnExit: true,
        memoryMax: cfg.jobs?.memoryMaxGB,
      });
      if (br.code !== 0) {
        const res: DeterminismArmResult = {
          arm: "serial-diff",
          ok: false,
          verdict: "CANNOT",
          seconds: (now() - t0) / 1000,
          detail: `serial-reference build failed: ${tailText(br.stderr || br.stdout, 300).trim()}`,
        };
        return { ok: false, arms: [res], summary: `determinism FAILED at serial-diff (CANNOT: ${res.detail})` };
      }
    }

    for (const arm of arms) {
      const t0 = now();
      const vars = {
        arm,
        pkg,
        serialPkg: serialPkg || pkg,
        src,
        label,
        workspace: cfg.workspace,
        python: cfg.python,
        venv: cfg.venv,
        skills: cfg.skillsDir,
        hash: label,
      };
      const r = await run(...shell(fillTemplate(tpl, vars)), {
        cwd: cfg.workspace,
        env: baseEnv,
        timeoutMs: 1_800_000,
        reapOnExit: true,
        memoryMax: cfg.jobs?.memoryMaxGB,
      });
      const seconds = (now() - t0) / 1000;
      const j = lastJson(r.stdout);
      const rawV = j?.verdict !== undefined ? String(j.verdict).toUpperCase() : undefined;
      let verdict: "PASS" | "FAIL" | "CANNOT";
      if (rawV === "CANNOT" || rawV === "INCONCLUSIVE") verdict = "CANNOT";
      else if (r.code === 0 && (rawV === undefined || rawV === "PASS")) verdict = "PASS";
      else verdict = "FAIL";
      const ok = verdict === "PASS";
      const detail = ok
        ? (j?.detail ? String(j.detail) : undefined)
        : (j?.reason || j?.detail ? String(j.reason ?? j.detail) : tailText(r.stderr || r.stdout, 300).trim() || `exit ${r.code}`);
      results.push({ arm, ok, verdict, seconds, ...(detail ? { detail } : {}) });
      if (!ok) {
        return {
          ok: false,
          arms: results,
          summary: `determinism FAILED at ${arm} (${verdict}${detail ? `: ${detail}` : ""})`,
        };
      }
    }

    return {
      ok: true,
      arms: results,
      summary: `determinism PASS (${results.map((r) => `${r.arm} ${r.seconds.toFixed(1)}s`).join(", ")})`,
    };
  } finally {
    if (serialTmp) fs.rmSync(serialTmp, { recursive: true, force: true });
  }
}
