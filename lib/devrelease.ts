import * as crypto from "node:crypto";
/**
 * Autonomous overnight HF `dev`-only champion-stacking & release policy (user directives 21:40 & 21:50 PT).
 *
 * Hard invariants:
 *   1. NEVER targets `main` (throws on any targetBranch !== "dev").
 *   2. Fast targeted `dev` minimum (full 49-prompt greedy / multisession / scenarios belong to `main` only):
 *        (a) author's micro bitwise/parity check,
 *        (b) one DevLab job: func + gates:full + determinism,
 *        (c) short self-consistency at shipped draft depth,
 *        (d) for prefill/attention/cache-path changes ONLY: chunking + small-config prefix_reuse endpoint.
 *   3. Cuts a dev release whenever:
 *        - any headline metric (incl. dec64k/dec131k/dec200k/pf64k/pf131k/pf200k) gained >= +2.0%, OR
 *        - >= 90 min elapsed with >= 1 accumulated kept win, OR
 *        - E3 presets tiers passed and are ready to ship.
 *   4. Deduplicates known same-idea siblings (S09 vs S10 -> keep only S10).
 *   5. Enforces CREDITS.md zero shrinkage and logs HF dev SHA + title to away-20261201.md.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** Fixed published card-session nonces (recorded in info.json; cold server per session guarantees cached_tokens==0). */
export const CARD_FIXED_NONCES = ["card-s1-v1", "card-s2-v1", "card-s3-v1"] as const;

/** Pipeline control covers BOTH DEV_CHECKS and CARD (rig3 tool preflight + local GPU 1-session smoke + real aggregation). */
export const PIPELINE_CONTROL_STAGES = ["DEV_CHECKS", "CARD"] as const;

/** Hard rule: EVERY card script MUST pass an end-to-end 1-session local GPU smoke (numbers discarded) before touching rig3! */
export const CARD_LOCAL_SMOKE_REQUIRED = true;

export function assertCardLocalSmokePassed(receiptPath: string, scriptPath: string): { ok: boolean; reason?: string } {
  if (!fs.existsSync(receiptPath)) {
    return { ok: false, reason: `CARD local GPU smoke receipt missing: ${receiptPath} (run --smoke on local GPU before touching rig3!)` };
  }
  if (!fs.existsSync(scriptPath)) {
    return { ok: false, reason: `CARD script missing: ${scriptPath}` };
  }
  try {
    const rec = JSON.parse(fs.readFileSync(receiptPath, "utf-8"));
    const curSha = crypto.createHash("sha256").update(fs.readFileSync(scriptPath)).digest("hex");
    if (rec?.verdict !== "LOCAL_CARD_SMOKE_PASS") return { ok: false, reason: `smoke verdict is ${rec?.verdict}` };
    if (rec?.numbers_discarded !== true) return { ok: false, reason: "local smoke MUST discard timings (localTimed=false)" };
    if (rec?.script_sha256 !== curSha) return { ok: false, reason: `card script modified since local smoke (${String(rec?.script_sha256).slice(0, 12)} != ${curSha.slice(0, 12)})` };
    return { ok: true };
  } catch (e: any) {
    return { ok: false, reason: `invalid smoke receipt: ${e?.message || e}` };
  }
}

export function cardSessionSeedFlag(sessionOneBased: 1 | 2 | 3): string[] {
  return ["--seed", CARD_FIXED_NONCES[sessionOneBased - 1]];
}

/**
 * Preflight CARD stage tools BEFORE taking any rig3 GPU lock:
 * invokes `perf.py --help` (verifying `--seed` and sibling module imports like `shell_command`)
 * and `c4_steady.py --help` (verifying `--streams` and imports) with the exact venv python.
 */
export function preflightCardStageTools(opts: {
  pythonBin: string;
  perfPy: string;
  c4Py: string;
  runHelp?: (bin: string, script: string) => { ok: boolean; output: string };
}): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const run = opts.runHelp ?? ((bin: string, script: string) => {
    try {
      const out = execFileSync(bin, [script, "--help"], { encoding: "utf-8", timeout: 15000, stdio: ["ignore", "pipe", "pipe"] });
      return { ok: true, output: out };
    } catch (e: any) {
      return { ok: false, output: String(e?.stderr || e?.stdout || e?.message || e) };
    }
  });
  const p = run(opts.pythonBin, opts.perfPy);
  if (!p.ok) errors.push(`perf.py --help failed: ${p.output.slice(0, 200)}`);
  else if (!p.output.includes("--seed")) errors.push("perf.py --help missing --seed flag");

  const c = run(opts.pythonBin, opts.c4Py);
  if (!c.ok) errors.push(`c4_steady.py --help failed: ${c.output.slice(0, 200)}`);
  else if (!c.output.includes("--max-tokens") || !c.output.includes("--model")) errors.push("c4_steady.py --help missing --model/--max-tokens flags");

  return { ok: errors.length === 0, errors };
}

/**
 * End-to-end CARD aggregation check (part of Pipeline Control CARD stage):
 * parses real `perf.py --seed` JSONL + `c4_steady.py` JSONL across 1+ sessions,
 * verifies every required card metric is present & non-empty (no StatisticsError!),
 * and computes exact medians.
 */
export function aggregateCardSessions(sessions: Array<{
  perfJsonl: string;
  c4Jsonl?: string;
  streams4Fallback?: number;
}>): {
  ok: boolean;
  medians: Record<string, number>;
  missing: string[];
} {
  const REQUIRED = ["decode", "decode_2k", "decode_32k", "prefill_1k", "prefill_2k", "prefill_8k", "prefill_16k", "prefill_32k", "streams4"];
  const perSess: Array<Record<string, number>> = [];
  for (const s of sessions) {
    const m: Record<string, number> = {};
    for (const ln of s.perfJsonl.split("\n")) {
      if (!ln.trim().startsWith("{")) continue;
      const r = JSON.parse(ln);
      if (typeof r.decode_tps === "number") m.decode = Math.round(r.decode_tps * 10) / 10;
      if (typeof r.decode_tps_2k === "number") m.decode_2k = Math.round(r.decode_tps_2k * 10) / 10;
      if (typeof r.decode_tps_32k === "number") m.decode_32k = Math.round(r.decode_tps_32k * 10) / 10;
      if (typeof r.decode_tps_code === "number") m.decode_code = Math.round(r.decode_tps_code * 10) / 10;
      for (const pf of r.prefill || []) {
        const pt = Number(pf.prompt_tokens || 0);
        if (pt >= 800 && pt <= 1600) m.prefill_1k = Math.round(Number(pf.prefill_tps) * 10) / 10;
        else if (pt >= 1800 && pt <= 3200) m.prefill_2k = Math.round(Number(pf.prefill_tps) * 10) / 10;
      }
      for (const pf of r.prefill_long || []) {
        const pt = Number(pf.prompt_tokens || 0);
        if (pt >= 7000 && pt <= 12000) m.prefill_8k = Math.round(Number(pf.prefill_tps) * 10) / 10;
        else if (pt >= 14000 && pt <= 22000) m.prefill_16k = Math.round(Number(pf.prefill_tps) * 10) / 10;
        else if (pt >= 30000) m.prefill_32k = Math.round(Number(pf.prefill_tps) * 10) / 10;
      }
    }
    if (s.c4Jsonl) {
      for (const ln of s.c4Jsonl.split("\n")) {
        if (!ln.trim().startsWith("{")) continue;
        const j = JSON.parse(ln);
        if (typeof j.agg_tps === "number") m.streams4 = Math.round(j.agg_tps * 10) / 10;
      }
    }
    if (m.streams4 === undefined && typeof s.streams4Fallback === "number") m.streams4 = Math.round(s.streams4Fallback * 10) / 10;
    perSess.push(m);
  }
  const missing: string[] = [];
  const medians: Record<string, number> = {};
  for (const k of REQUIRED) {
    const vals = perSess.map((x) => x[k]).filter((v): v is number => typeof v === "number" && Number.isFinite(v)).sort((a, b) => a - b);
    if (vals.length !== sessions.length || vals.length === 0) {
      missing.push(k);
    } else {
      const mid = Math.floor(vals.length / 2);
      medians[k] = vals.length % 2 === 1 ? vals[mid] : Math.round(((vals[mid - 1] + vals[mid]) / 2) * 10) / 10;
    }
  }
  return { ok: missing.length === 0, medians, missing };
}

/**
 * Zero-check / zero-runtime guard (enforced everywhere — gate scripts, full_sweep.py, Release Lane):
 * ANY check verdict with 0 executed checks OR <= 0s runtime is a HARD FAIL, even if the JSON says "PASS"!
 */
export function validateCheckVerdict(result: {
  verdict?: string;
  total_seconds?: number;
  checks?: Record<string, unknown> | unknown[];
  executedChecks?: number;
}): { ok: boolean; reason?: string } {
  const sec = typeof result.total_seconds === "number" ? result.total_seconds : 0;
  const nChecks = typeof result.executedChecks === "number"
    ? result.executedChecks
    : Array.isArray(result.checks)
      ? result.checks.length
      : (result.checks && typeof result.checks === "object" ? Object.keys(result.checks).length : 0);
  if (nChecks <= 0) return { ok: false, reason: `FAIL: zero executed checks (checks=${nChecks})` };
  if (sec <= 0) return { ok: false, reason: `FAIL: non-positive runtime (total_seconds=${sec})` };
  if (String(result.verdict || "").toUpperCase() !== "PASS") return { ok: false, reason: `FAIL: verdict=${result.verdict}` };
  return { ok: true };
}

/**
 * Structural rendered-card guard (refuses to publish stale or zero-valued cards!):
 *  1. Every headline and L3 metric MUST be strictly > 0 (never publish 0.0!).
 *  2. Rendered README.md MUST contain the release's actual headline medians (catches stale measurements.loom!).
 *  3. If programsSha256 changed from prevProgramsSha256, headline values MUST NOT all equal previous release's values.
 */
export function validateRenderedCard(opts: {
  readmeText: string;
  medians: Record<string, number>;
  l3Metrics?: Record<string, number>;
  siteMetrics?: Record<string, number>;
  programsSha256?: string;
  prevProgramsSha256?: string;
  prevMedians?: Record<string, number>;
}): { ok: boolean; errors: string[] } {
  const errors: string[] = [];
  const HEADLINES = ["decode", "decode_2k", "decode_32k", "prefill_1k", "prefill_2k", "prefill_8k", "prefill_16k", "prefill_32k", "streams4"];
  for (const k of HEADLINES) {
    const v = opts.medians[k];
    if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
      errors.push(`headline metric ${k} is missing or <= 0 (${v})`);
    }
  }
  if (opts.l3Metrics) {
    for (const [k, v] of Object.entries(opts.l3Metrics)) {
      if (typeof v !== "number" || !Number.isFinite(v) || v <= 0) {
        errors.push(`L3 metric ${k} is <= 0 (${v}) — never publish 0.0!`);
      }
    }
  }
  for (const k of ["decode", "decode_32k", "prefill_32k", "streams4"]) {
    const v = opts.medians[k];
    if (typeof v === "number" && v > 0) {
      const s1 = v.toFixed(1);
      if (!opts.readmeText.includes(s1)) {
        errors.push(`README.md does not contain expected ${k}=${s1} (stale measurements.loom?)`);
      }
    }
  }
  if (
    opts.programsSha256 && opts.prevProgramsSha256
    && opts.programsSha256 !== opts.prevProgramsSha256
    && opts.prevMedians
  ) {
    const shared = HEADLINES.filter((k) => typeof opts.medians[k] === "number" && typeof opts.prevMedians![k] === "number");
    if (shared.length >= 4 && shared.every((k) => Math.abs(opts.medians[k] - opts.prevMedians![k]) < 1e-6)) {
      errors.push("all headline metrics are identical to previous release despite changed programs_sha256");
    }
  }
  if (opts.siteMetrics) {
    // Verify EVERY site metric (from summarize_info.py) equals the rendered README benchmark table value!
    const readmeRowLabel: Record<string, RegExp> = {
      decode: /\|\s*decode tok\/s,\s*short prompt\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      decode_2k: /\|\s*decode tok\/s,\s*2k context\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      decode_32k: /\|\s*decode tok\/s,\s*32k context\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      decode_code: /\|\s*decode tok\/s,\s*code prompt\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      prefill_1k: /\|\s*prefill tok\/s,\s*1k (?:document|prompt)\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      prefill_2k: /\|\s*prefill tok\/s,\s*2k (?:document|prompt)\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      prefill_8k: /\|\s*prefill tok\/s,\s*8k (?:document|prompt)\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      prefill_16k: /\|\s*prefill tok\/s,\s*16k (?:document|prompt)\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      prefill_32k: /\|\s*prefill tok\/s,\s*32k (?:document|prompt)\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
      streams4: /\|\s*4 streams,\s*aggregate tok\/s\s*\(drafting off\)\s*\|[^|]*\|\s*([0-9]+(?:\.[0-9]+)?)\s*\|/i,
    };
    for (const [mk, rx] of Object.entries(readmeRowLabel)) {
      const siteVal = opts.siteMetrics[mk];
      if (typeof siteVal !== "number" || !Number.isFinite(siteVal)) continue;
      const m = opts.readmeText.match(rx);
      if (!m) {
        errors.push(`README benchmark table missing row for site metric ${mk} (site=${siteVal})`);
      } else {
        const rdVal = Number.parseFloat(m[1]);
        if (Math.abs(rdVal - siteVal) > 0.11) {
          errors.push(`site metric ${mk}=${siteVal} disagrees with README table value ${rdVal}`);
        }
      }
    }
  }
  return { ok: errors.length === 0, errors };
}

export const OVERNIGHT_DEV_HEADLINE_METRICS = new Set([
  "decode", "dec", "dec_tps",
  "decode_2k", "dec2k",
  "decode_32k", "dec32k", "dec33k", "dec33k_tps",
  "decode_code", "code", "code_tps",
  "prefill_1k", "pf1k", "prefill_2k", "pf2k", "pf2k_tps",
  "prefill_8k", "pf8k", "pf8k_tps", "prefill_16k", "pf16k",
  "prefill_32k", "pf32k", "pf33k", "pf33k_tps",
  "streams4", "c4", "c4_tps",
  "dec64k", "decode_64k", "pf64k", "prefill_64k",
  "dec128k", "dec131k", "dec131k_tps", "decode_128k", "pf128k", "pf131k", "pf131k_tps", "prefill_128k",
  "dec200k", "decode_200k", "pf200k", "prefill_200k",
  "dec512k", "pf512k", "dec1m", "pf1m",
]);

export interface DevReleaseChecks {
  /** (a) Change's own micro bitwise/parity check written by author. */
  microCheckPass: boolean;
  /** (b) One DevLab job: func + gates:full + determinism. */
  devlabFuncGatesDetPass: boolean;
  /** (c) Short self-consistency at shipped draft depth (handful of prompts). */
  shortSelfConsistencyPass: boolean;
  /** True when the change touches prefill, attention, or prefix-cache paths. */
  touchesPrefillOrCache?: boolean;
  /** (d) Required ONLY when touchesPrefillOrCache=true: chunking + small-config prefix_reuse endpoint. */
  chunkingAndPrefixEndpointPass?: boolean;
  coldCard3SessionsDone: boolean;
  creditsNoShrinkagePass: boolean;
}

export function shouldCutDevRelease(opts: {
  targetBranch: string;
  headlineDeltasPct: Record<string, number>;
  stackedWinsCount: number;
  minutesSinceLastRelease: number;
  e3PresetsReady?: boolean;
  checks: DevReleaseChecks;
  minGainPct?: number;
  minIntervalMin?: number;
}): { cut: boolean; trigger?: string; missingChecks: string[] } {
  if (opts.targetBranch !== "dev") {
    throw new Error(`REFUSED: overnight autonomous release MUST target 'dev' only, got '${opts.targetBranch}'`);
  }
  const missingChecks: string[] = [];
  if (!opts.checks.microCheckPass) missingChecks.push("microCheckPass");
  if (!opts.checks.devlabFuncGatesDetPass) missingChecks.push("devlabFuncGatesDetPass");
  if (!opts.checks.shortSelfConsistencyPass) missingChecks.push("shortSelfConsistencyPass");
  if (opts.checks.touchesPrefillOrCache && !opts.checks.chunkingAndPrefixEndpointPass) {
    missingChecks.push("chunkingAndPrefixEndpointPass");
  }
  if (!opts.checks.coldCard3SessionsDone) missingChecks.push("coldCard3SessionsDone");
  if (!opts.checks.creditsNoShrinkagePass) missingChecks.push("creditsNoShrinkagePass");

  if (missingChecks.length > 0) {
    return { cut: false, missingChecks };
  }

  const minGain = opts.minGainPct ?? 2.0;
  const minInterval = opts.minIntervalMin ?? 90;

  const bigWins = Object.entries(opts.headlineDeltasPct)
    .filter(([k, v]) => OVERNIGHT_DEV_HEADLINE_METRICS.has(k) && v >= minGain)
    .sort((a, b) => b[1] - a[1]);

  if (bigWins.length > 0) {
    return {
      cut: true,
      trigger: `headline gain >= +${minGain}% (${bigWins.map(([k, v]) => `${k} +${v.toFixed(2)}%`).join(", ")})`,
      missingChecks: [],
    };
  }
  if (opts.stackedWinsCount > 0 && opts.minutesSinceLastRelease >= minInterval) {
    return {
      cut: true,
      trigger: `accumulated ${opts.stackedWinsCount} win(s) after ${Math.round(opts.minutesSinceLastRelease)}m (>= ${minInterval}m)`,
      missingChecks: [],
    };
  }
  if (opts.e3PresetsReady) {
    return {
      cut: true,
      trigger: "E3 presets validated & ready to ship on dev",
      missingChecks: [],
    };
  }
  return { cut: false, missingChecks: [] };
}

/** Deduplicate same-idea sibling candidates (user/supervisor rule: S09 & S10 are same idea -> keep only S10). */
export function dedupeSiblingWins<T extends { name: string }>(wins: T[]): T[] {
  const hasS10 = wins.some((w) => /^S10_/i.test(w.name));
  const seen = new Set<string>();
  const out: T[] = [];
  for (const w of wins) {
    if (hasS10 && /^S09_/i.test(w.name)) continue;
    if (seen.has(w.name)) continue;
    seen.add(w.name);
    out.push(w);
  }
  return out;
}

/** Verify CREDITS.md never shrinks in bytes or table rows before pushing a dev release. */
export function verifyCreditsNoShrinkage(prevContent: string, nextContent: string): { ok: boolean; reason?: string } {
  const prevRows = prevContent.split("\n").filter((l) => l.trim().startsWith("|")).length;
  const nextRows = nextContent.split("\n").filter((l) => l.trim().startsWith("|")).length;
  if (nextContent.length < prevContent.length) {
    return { ok: false, reason: `CREDITS.md shrank in bytes (${prevContent.length} -> ${nextContent.length})` };
  }
  if (nextRows < prevRows) {
    return { ok: false, reason: `CREDITS.md lost table rows (${prevRows} -> ${nextRows})` };
  }
  return { ok: true };
}

export interface DevCheckCommand {
  name: string;
  argv: string[];
  env?: Record<string, string>;
}

/**
 * Structural preflight guard (mandatory BEFORE taking any GPU lock for dev-minimum checks):
 * Catches missing --p01-pkg on gate_prefix_reuse --checks logits, missing --pkg/script/venv paths,
 * and missing LOOM_VENV on gate_self_consistency BEFORE acquiring a GPU lock.
 */
export function preflightDevChecksPlan(
  checks: DevCheckCommand[],
  existsFn: (p: string) => boolean = fs.existsSync,
): { ok: true; plan: string[] } {
  const plan: string[] = [];
  if (checks.length === 0) {
    throw new Error("preflightDevChecksPlan: empty checks plan");
  }
  for (const c of checks) {
    const line = c.argv.join(" ");
    // 1. gate_prefix_reuse.py with logits check MUST pass --p01-pkg <existing_dir>
    if (line.includes("gate_prefix_reuse.py")) {
      const checksIdx = c.argv.indexOf("--checks");
      const checksVal = checksIdx >= 0 ? (c.argv[checksIdx + 1] || "") : "logits";
      const wantsLogits = checksVal === "" || checksVal.includes("logits") || checksVal === "all";
      const p01Idx = c.argv.indexOf("--p01-pkg");
      const p01Path = p01Idx >= 0 ? (c.argv[p01Idx + 1] || "") : "";
      if (wantsLogits && !p01Path) {
        throw new Error(`Preflight REFUSED (${c.name}): gate_prefix_reuse.py with logits check requires --p01-pkg <hooks-twin-dir>`);
      }
      if (p01Path && !existsFn(p01Path)) {
        throw new Error(`Preflight REFUSED (${c.name}): --p01-pkg path does not exist: ${p01Path}`);
      }
      // Verify the twin actually has llm.logits=true AND compiled P01/P11 hooks (not an unhooked copy!)
      if (wantsLogits && p01Path && existsFn === fs.existsSync) {
        const mjPath = path.join(p01Path, "model.json");
        const mjTxt = fs.existsSync(mjPath) ? fs.readFileSync(mjPath, "utf-8") : "";
        if (!mjTxt.includes('"llm.logits": true') && !mjTxt.includes('"llm.logits":true')) {
          throw new Error(`Preflight REFUSED (${c.name}): --p01-pkg ${p01Path}/model.json missing "llm.logits": true (must build with P01_HOOKS=1!)`);
        }
        const ctrlPath = path.join(p01Path, "program", "control.loom");
        const ctrlTxt = fs.existsSync(ctrlPath) ? fs.readFileSync(ctrlPath, "utf-8") : "";
        if (!ctrlTxt.includes("p01") && !ctrlTxt.includes("P01") && !ctrlTxt.includes("1345392972")) {
          throw new Error(`Preflight REFUSED (${c.name}): --p01-pkg ${p01Path}/program/control.loom lacks compiled P01/P11 hooks!`);
        }
      }
    }
    // 2. gate_self_consistency.py MUST set LOOM_VENV or --venv to an existing venv
    if (line.includes("gate_self_consistency.py")) {
      const venv = c.env?.LOOM_VENV || (c.argv.includes("--venv") ? c.argv[c.argv.indexOf("--venv") + 1] : "");
      if (!venv || !existsFn(venv)) {
        throw new Error(`Preflight REFUSED (${c.name}): gate_self_consistency.py requires existing LOOM_VENV or --venv (got '${venv}')`);
      }
    }
    // 3. Any explicit --pkg, --venv, or --kit flag must exist
    for (const flag of ["--pkg", "--venv", "--kit"]) {
      const idx = c.argv.indexOf(flag);
      if (idx >= 0) {
        const val = c.argv[idx + 1] || "";
        if (!val || !existsFn(val)) {
          throw new Error(`Preflight REFUSED (${c.name}): ${flag} path does not exist: ${val}`);
        }
      }
    }
    // 4. Real --help arg validation for Python scripts (catches missing required flags like --kit AND misspelled flags like --n-seeds!)
    const pyIdx = c.argv.findIndex((a) => a.endsWith(".py"));
    if (pyIdx >= 1 && existsFn === fs.existsSync && fs.existsSync(c.argv[pyIdx])) {
      const helpRes = spawnSync(c.argv[0], [c.argv[pyIdx], "--help"], { encoding: "utf-8", timeout: 10000 });
      if (helpRes.status === 0 && helpRes.stdout) {
        const helpTxt = helpRes.stdout;
        // Extract usage block (from `usage:` up to first blank line)
        const usageMatch = helpTxt.match(/^usage:[\s\S]*?(?:\n\n|$)/m);
        if (usageMatch) {
          // Strip bracketed optional args `[...]` to find REQUIRED `--flag` entries!
          const reqOnly = usageMatch[0].replace(/\[[^\]]*\]/g, "");
          const reqFlags = [...reqOnly.matchAll(/(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]);
          for (const rf of reqFlags) {
            if (!c.argv.includes(rf)) {
              throw new Error(`Preflight REFUSED (${c.name}): missing required flag ${rf} for ${path.basename(c.argv[pyIdx])}`);
            }
          }
        }
        // Reject any passed `--flag` that does not appear anywhere in `--help`!
        const knownFlags = new Set([...helpTxt.matchAll(/(--[a-zA-Z0-9_-]+)/g)].map((m) => m[1]));
        if (knownFlags.size > 0) {
          for (const tok of c.argv.slice(pyIdx + 1)) {
            if (tok.startsWith("--")) {
              const fk = tok.split("=")[0];
              if (!knownFlags.has(fk)) {
                throw new Error(`Preflight REFUSED (${c.name}): unknown flag ${fk} not accepted by ${path.basename(c.argv[pyIdx])}`);
              }
            }
          }
        }
      }
    }
    plan.push(`[${c.name}] ${line}`);
  }
  return { ok: true, plan };
}

/** Append an HF `dev` release entry to a markdown log (idempotent by sha). */
export function appendAwayReleaseLog(
  logPath: string,
  entry: {
    tsPt: string;
    hfDevSha: string;
    title: string;
    programsSha256: string;
    deltasSummary: string;
    siteCheckPass: boolean;
  },
): boolean {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const prev = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf-8") : "";
  if (prev.includes(entry.hfDevSha)) return false;
  const line = `- **${entry.tsPt}** | HF \`dev\` \`${entry.hfDevSha}\` | **${entry.title}** | \`programs_sha256=${entry.programsSha256.slice(0, 12)}\` | ${entry.deltasSummary} | \`site_check dev: ${entry.siteCheckPass ? "PASS" : "FAIL"}\`\n`;
  fs.appendFileSync(logPath, line, "utf-8");
  return true;
}
