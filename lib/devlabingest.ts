/**
 * Fail-closed DevLab artifact parser, paired-delta verdict evaluator, experiments.jsonl writer,
 * and Stage-2 rig3 confirm queue handoff.
 *
 * Guarantees:
 *  - Extracts ALL paired metrics: decode, decode_2k, decode_code, decode_32k, c4, AND prefill
 *    (pf1k, pf2k, pf8k, pf16k, pf32k from `perf_fun*.jsonl` vs `perf_staging*.jsonl`, which are
 *    absent from `results.tsv`!).
 *  - Evaluates via `evaluateDevlabPerfScreen()` using PR #1813's seeded 85 W A/A noise bands.
 *  - Classifies `ERROR` / missing staging sessions as `INFRA_ERROR` (never silent drop or false pass).
 *  - Writes per-candidate `kind: "screen"` verdict entries (preserving E7 `source` tag!) into
 *    `experiments.jsonl` BEFORE any PR cleanup is allowed.
 *  - Queues every `PASS_TO_RIG3` screen passer straight into `rig3_confirm_queue.jsonl`.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  evaluateDevlabPerfScreen,
  TRADE_REBUILD_INSTRUCTION,
  type DevlabRunRecord,
  type DevlabScreenMetricDelta,
} from "./devlab.ts";
import { type DevlabConfig, defaultDevlabLane } from "./config.ts";
import { slugifyCandidate } from "./rig3worker.ts";
import {
  checkRunnerDecodeCollapse,
  checkTelemetryDegraded,
  filterOutliers3Mad,
  loadCalibratedBands,
  recordRunnerOutcome,
  type RunnerTelemetrySample,
} from "./devlabstats.ts";

export const DEFAULT_AA_CALIBRATION_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "aa_calibration.json",
);

export interface ParsedJobVerdict {
  jobDir: string;
  jobName: string;
  trialHint: string;
  runner?: string;
  kind: "screen" | "gates" | "cal" | "profile";
  decision: "PASS_TO_RIG3" | "TRADE" | "REJECT" | "INFRA_ERROR" | "GATES_PASS" | "GATES_FAIL" | "CAL_DATA" | "PROFILE_OK";
  profileScenarios?: Record<string, {
    totalGpuMs: number;
    topKernel?: string;
    topKernelMs?: number;
    promptTokens?: number;
    prefillTps?: number;
    decodeTps?: number;
    status: "ok" | "error";
    error?: string;
  }>;
  metrics: Record<string, DevlabScreenMetricDelta & { funMedian: number; stagingMedian: number; n: number; droppedFun?: number; droppedStaging?: number }>;
  outliersDropped?: Array<{ metric: string; side: "fun" | "staging"; value: number; median: number; score: number }>;
  telemetryDegraded?: boolean;
  telemetryReasons?: string[];
  winners: Array<{ metric: string; deltaPct: number; ciLowPct: number }>;
  regressions: Array<{ metric: string; deltaPct: number }>;
  reason: string;
  errorDetail?: string;
}

function median(vals: number[]): number {
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function parsePerfJsonlMetrics(files: string[]): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  const add = (k: string, v: unknown) => {
    if (typeof v === "number" && Number.isFinite(v) && v > 0) {
      (out[k] ??= []).push(v);
    }
  };
  for (const fp of files) {
    if (!fs.existsSync(fp)) continue;
    for (const ln of fs.readFileSync(fp, "utf-8").split("\n")) {
      const s = ln.trim();
      if (!s.startsWith("{")) continue;
      let r: any;
      try { r = JSON.parse(s); } catch { continue; }
      add("decode", r.decode_tps);
      add("decode_2k", r.decode_tps_2k);
      add("decode_code", r.decode_tps_code);
      add("decode_32k", r.decode_tps_32k);
      for (const pf of [...(r.prefill || []), ...(r.prefill_long || [])]) {
        const pt = Number(pf?.prompt_tokens || 0);
        const val = Number(pf?.prefill_tps || 0);
        if (pt >= 800 && pt <= 1600) add("pf1k", val);
        else if (pt >= 1800 && pt <= 3200) add("pf2k", val);
        else if (pt >= 7000 && pt <= 12000) add("pf8k", val);
        else if (pt >= 14000 && pt <= 22000) add("pf16k", val);
        else if (pt >= 30000) add("pf32k", val);
      }
      if (typeof r.agg_tps === "number" && r.streams === 4) {
        add("c4", r.agg_tps);
      }
    }
  }
  return out;
}

function parseSummaryC4(summary: any, key: string): number | null {
  const txt = String(summary?.results?.[key] || "");
  const m = txt.match(/median\s+(\d+(?:\.\d+)?)/i);
  return m ? Number.parseFloat(m[1]) : null;
}

/** Compute paired relative delta % with 3x MAD outlier filtering and conservative paired CI [min, max]. */
function pairedDelta(
  funValsRaw: number[],
  stgValsRaw: number[],
  metric: string,
  outlierLog: Array<{ metric: string; side: "fun" | "staging"; value: number; median: number; score: number }>,
): (DevlabScreenMetricDelta & { funMedian: number; stagingMedian: number; n: number; droppedFun: number; droppedStaging: number }) | null {
  if (!funValsRaw.length || !stgValsRaw.length) return null;
  const ff = filterOutliers3Mad(funValsRaw);
  const sf = filterOutliers3Mad(stgValsRaw);
  for (const d of ff.dropped) outlierLog.push({ metric, side: "fun", value: d.value, median: d.median, score: d.score });
  for (const d of sf.dropped) outlierLog.push({ metric, side: "staging", value: d.value, median: d.median, score: d.score });
  const funVals = ff.kept;
  const stgVals = sf.kept;
  const n = Math.min(funVals.length, stgVals.length);
  if (n === 0) return null;
  const fm = median(funVals);
  const sm = median(stgVals);
  if (fm <= 0) return null;
  const deltaPct = Math.round(((sm - fm) / fm) * 10000) / 100;
  const pairDeltas: number[] = [];
  for (let i = 0; i < n; i++) {
    if (funVals[i] > 0) pairDeltas.push(((stgVals[i] - funVals[i]) / funVals[i]) * 100);
  }
  const ciLowPct = pairDeltas.length ? Math.round(Math.min(...pairDeltas) * 100) / 100 : deltaPct;
  const ciHighPct = pairDeltas.length ? Math.round(Math.max(...pairDeltas) * 100) / 100 : deltaPct;
  return {
    deltaPct,
    ciLowPct,
    ciHighPct,
    funMedian: Math.round(fm * 100) / 100,
    stagingMedian: Math.round(sm * 100) / 100,
    n,
    droppedFun: ff.dropped.length,
    droppedStaging: sf.dropped.length,
  };
}

function readRunnerTelemetry(jdir: string): RunnerTelemetrySample[] {
  const out: RunnerTelemetrySample[] = [];
  for (const fn of ["telemetry_before.json", "telemetry_after.json"]) {
    const p = path.join(jdir, fn);
    if (fs.existsSync(p)) {
      try { out.push(JSON.parse(fs.readFileSync(p, "utf-8"))); } catch {}
    }
  }
  const samplesP = path.join(jdir, "telemetry_samples.jsonl");
  if (fs.existsSync(samplesP)) {
    for (const ln of fs.readFileSync(samplesP, "utf-8").split("\n")) {
      if (ln.trim().startsWith("{")) {
        try { out.push(JSON.parse(ln.trim())); } catch {}
      }
    }
  }
  return out;
}

function extractServeErrorSnippet(jdir: string): string | undefined {
  for (const fn of ["serve_staging.out", "serve_stagingnd.out", "install_staging.log"]) {
    const p = path.join(jdir, fn);
    if (!fs.existsSync(p)) continue;
    const txt = fs.readFileSync(p, "utf-8");
    const lines = txt.split("\n").filter((l) => /error|fail|undefined|mismatch|exception/i.test(l));
    if (lines.length) return lines.slice(-3).join(" | ").slice(0, 280);
  }
  return undefined;
}

/**
 * The lane a job belongs to: the devlab.lanes name in its `sab-<lane>-` job name, else `hint` (its run's workspace),
 * else the first primary lane.
 */
function jobLane(jobName: string, lanes: DevlabConfig["lanes"], hint?: string): string | undefined {
  const named = Object.keys(lanes).sort((a, b) => b.length - a.length).find((n) => jobName.startsWith(`sab-${n}-`));
  return named ?? (hint && lanes[hint] ? hint : defaultDevlabLane(lanes)) ?? hint;
}

/** A job name less its `sab-screen-` or `sab-<lane>-` prefix and a non-default `<device>-` after it: the trial. */
function trialOfJob(jobName: string, lanes: DevlabConfig["lanes"], devices: string[]): string {
  if (jobName.startsWith("sab-screen-")) return jobName.slice("sab-screen-".length);
  const lane = Object.keys(lanes).sort((a, b) => b.length - a.length).find((n) => jobName.startsWith(`sab-${n}-`));
  if (!lane) return jobName;
  const rest = jobName.slice(`sab-${lane}-`.length);
  const dev = devices.slice(1).find((d) => rest.startsWith(`${d}-`));
  return dev ? rest.slice(dev.length + 1) : rest;
}

/**
 * Parse all `devlab-*` job directories inside an artifact directory into structured verdicts. `lanes`/`devices`
 * (devlab.lanes, devlab.devices) name the job prefixes and each lane's decode floors; `laneHint`: the run's workspace.
 */
export function parseDevlabArtifactsDir(
  artDir: string,
  opts: { lanes?: DevlabConfig["lanes"]; devices?: DevlabConfig["devices"]; laneHint?: string } = {},
): ParsedJobVerdict[] {
  if (!fs.existsSync(artDir)) return [];
  const lanes = opts.lanes ?? {};
  const deviceNames = Object.keys(opts.devices ?? {});
  const subdirs = fs.readdirSync(artDir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => path.join(artDir, d.name));
  // If summary.json sits directly in artDir, inspect artDir itself too
  const candidates = subdirs.length ? subdirs : [artDir];
  const out: ParsedJobVerdict[] = [];

  for (const jdir of candidates) {
    const sumPath = path.join(jdir, "summary.json");
    const gatesPath = path.join(jdir, "gates_staging", "gates.json");
    if (!fs.existsSync(sumPath) && !fs.existsSync(gatesPath)) continue;

    let summary: any = {};
    try { if (fs.existsSync(sumPath)) summary = JSON.parse(fs.readFileSync(sumPath, "utf-8")); } catch {}
    const jobName = String(summary.job || path.basename(jdir).replace(/^devlab-/, ""));
    const trialHint = trialOfJob(jobName, lanes, deviceNames);
    const runner = typeof summary.runner === "string" ? summary.runner : undefined;
    const resMap: Record<string, string> = summary.results || {};

    // Gates-only job?
    if (fs.existsSync(gatesPath) && !("perf:fun:1" in resMap)) {
      let g: any = {};
      try { g = JSON.parse(fs.readFileSync(gatesPath, "utf-8")); } catch {}
      // Tooling/harness model-ID mismatch (HTTP 404 model_not_found / loom_route_error) is INFRA_ERROR, NEVER a model GATES_FAIL!
      const gatesOutText = ["gates_staging.out", "gates.out"]
        .map((fn) => path.join(jdir, fn))
        .filter((fp) => fs.existsSync(fp))
        .map((fp) => fs.readFileSync(fp, "utf-8"))
        .join("\n");
      const hasModelNotFound = /model_not_found|loom_route_error/i.test(gatesOutText);
      const pass = !hasModelNotFound && g.verdict === "PASS" && !Object.values(resMap).some((v) => String(v).includes("FAIL") || String(v) === "ERROR");
      out.push({
        jobDir: jdir, jobName, trialHint, runner, kind: "gates",
        decision: hasModelNotFound ? "INFRA_ERROR" : (pass ? "GATES_PASS" : "GATES_FAIL"),
        metrics: {}, winners: [], regressions: [],
        reason: hasModelNotFound
          ? `INFRA: tooling model-ID mismatch (HTTP 404 model_not_found — not a model verdict; gates=${g.verdict || "?"})`
          : `gates=${g.verdict || "?"} (${g.seconds || 0}s)`,
      });
      continue;
    }

    // Profile job (`profile:*` keys in summary.json)? Parse `profile:<v>:<scen>` AND `profile:<v>: "N tables"` formats cleanly!
    const profileKeys = Object.keys(resMap).filter((k) => k.startsWith("profile:"));
    if (profileKeys.length > 0 && !("perf:fun:1" in resMap)) {
      const scenarios: NonNullable<ParsedJobVerdict["profileScenarios"]> = {};
      const jfiles = fs.readdirSync(jdir);
      const scenNames = new Set<string>();
      for (const pk of profileKeys) {
        const parts = pk.split(":");
        if (parts.length >= 3) {
          scenNames.add(parts.slice(2).join(":"));
        } else if (parts.length === 2) {
          // Format `"profile:staging": "3 tables"` — discover scenarios from `profile_<variant>_<scen>.(json|md|serve.log|table.txt)`!
          const prefix = `profile_${parts[1]}_`;
          for (const f of jfiles) {
            if (!f.startsWith(prefix)) continue;
            const m = f.slice(prefix.length).match(/^([a-zA-Z0-9_-]+)\.(?:json|md|serve\.log|table\.txt)$/);
            if (m) scenNames.add(m[1]);
          }
        }
      }
      for (const sc of [...scenNames].sort()) {
        const jsonFile = jfiles.find((f) => f.endsWith(`_${sc}.json`) && !f.endsWith(`_${sc}.req.json`));
        const serveLog = jfiles.find((f) => f.endsWith(`_${sc}.serve.log`));
        const mdFile = jfiles.find((f) => f.endsWith(`_${sc}.md`) || f.endsWith(`_${sc}.table.txt`));
        const reqFile = jfiles.find((f) => f.endsWith(`_${sc}.req.json`));
        const errFile = jfiles.find((f) => f.endsWith(`_${sc}.req.err`));
        let totalGpuMs = 0;
        let topKernel: string | undefined;
        let topKernelMs = 0;
        if (jsonFile) {
          try {
            const pj = JSON.parse(fs.readFileSync(path.join(jdir, jsonFile), "utf-8"));
            if (typeof pj?.busy_ms === "number" && pj.busy_ms > 0) totalGpuMs = pj.busy_ms;
            if (Array.isArray(pj?.kernels) && pj.kernels.length > 0) {
              const k0 = pj.kernels[0];
              if (k0?.kernel || k0?.name) topKernel = String(k0.kernel || k0.name);
              if (typeof k0?.ms === "number") topKernelMs = k0.ms;
              if (totalGpuMs <= 0) {
                totalGpuMs = pj.kernels.reduce((acc: number, k: any) => acc + (typeof k?.ms === "number" ? k.ms : 0), 0);
              }
            }
          } catch {}
        }
        if (totalGpuMs <= 0 && serveLog) {
          const kTotals = new Map<string, number>();
          for (const ln of fs.readFileSync(path.join(jdir, serveLog), "utf-8").split("\n")) {
            const m = ln.match(/dispatch\s+(\S+)\s+count=\d+\s+total=([\d.]+)\s*(us|ms|s)\b/);
            if (!m) continue;
            const v = Number(m[2]);
            const ms = m[3] === "ms" ? v : m[3] === "us" ? v / 1000 : v * 1000;
            kTotals.set(m[1], (kTotals.get(m[1]) || 0) + ms);
            totalGpuMs += ms;
          }
          for (const [k, ms] of kTotals) {
            if (ms > topKernelMs) { topKernelMs = ms; topKernel = k; }
          }
        }
        if (totalGpuMs <= 0 && mdFile) {
          for (const ln of fs.readFileSync(path.join(jdir, mdFile), "utf-8").split("\n")) {
            if (!ln.startsWith("| ") || ln.startsWith("| kernel") || ln.startsWith("| family") || ln.startsWith("|---")) continue;
            const cols = ln.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((s) => s.trim());
            if (cols.length === 7) {
              const ms = Number(cols[3]);
              if (Number.isFinite(ms)) {
                totalGpuMs += ms;
                if (ms > topKernelMs) { topKernelMs = ms; topKernel = cols[0]; }
              }
            }
          }
        }
        let promptTokens: number | undefined;
        let prefillTps: number | undefined;
        let decodeTps: number | undefined;
        if (reqFile) {
          try {
            const rj = JSON.parse(fs.readFileSync(path.join(jdir, reqFile), "utf-8"));
            const r0 = Array.isArray(rj?.requests) ? rj.requests[0] : null;
            if (r0) {
              if (typeof r0.prompt_tokens === "number") promptTokens = r0.prompt_tokens;
              if (typeof r0.prefill_tps === "number") prefillTps = r0.prefill_tps;
              if (typeof r0.decode_tps === "number") decodeTps = r0.decode_tps;
            }
          } catch {}
        }
        const errTxt = errFile ? fs.readFileSync(path.join(jdir, errFile), "utf-8").trim() : "";
        scenarios[sc] = totalGpuMs > 0
          ? { totalGpuMs: Math.round(totalGpuMs * 10) / 10, topKernel, topKernelMs: Math.round(topKernelMs * 10) / 10, promptTokens, prefillTps, decodeTps, status: "ok" }
          : { totalGpuMs: 0, status: "error", error: errTxt.slice(0, 180) || resMap[`profile:staging:${sc}`] || "no dispatch profile data" };
      }
      const okCount = Object.values(scenarios).filter((s) => s.status === "ok").length;
      const totScens = Object.keys(scenarios).length;
      const rawStepVals = profileKeys.map((pk) => `${pk}=${resMap[pk]}`).join("; ");
      const tablesMatch = profileKeys.some((pk) => /^\s*[1-9]\d*\s+tables?\b/i.test(String(resMap[pk] || "")));
      const isOk = okCount > 0 || tablesMatch;
      out.push({
        jobDir: jdir, jobName, trialHint, runner, kind: "profile",
        decision: isOk ? "PROFILE_OK" : "INFRA_ERROR",
        profileScenarios: scenarios,
        metrics: {}, winners: [], regressions: [],
        reason: totScens > 0
          ? `profile scenarios ok=${okCount}/${totScens} (${Object.entries(scenarios).map(([k, s]) => `${k}:${s.status === "ok" ? `${s.totalGpuMs}ms` : "ERR"}`).join(", ")})`
          : `profile (${rawStepVals})`,
      });
      continue;
    }

    // Check staging ERROR (e.g. undefined kernel symbol, load failure)
    const errSteps = Object.entries(resMap).filter(([k, v]) => k.includes("staging") && String(v).toUpperCase().includes("ERROR"));
    if (errSteps.length > 0) {
      const snip = extractServeErrorSnippet(jdir);
      out.push({
        jobDir: jdir, jobName, trialHint, runner, kind: "screen",
        decision: "INFRA_ERROR",
        metrics: {}, winners: [], regressions: [],
        reason: `staging step ERROR (${errSteps.map(([k]) => k).join(", ")})${snip ? `: ${snip}` : ""}`,
        errorDetail: snip,
      });
      continue;
    }

    const files = fs.readdirSync(jdir);
    const funFiles = files.filter((f) => /^perf_fun.*\.jsonl$/.test(f)).map((f) => path.join(jdir, f));
    const stgFiles = files.filter((f) => /^perf_staging.*\.jsonl$/.test(f)).map((f) => path.join(jdir, f));
    const mf = parsePerfJsonlMetrics(funFiles);
    const ms = parsePerfJsonlMetrics(stgFiles);

    // Check runner telemetry degradation AND decode-collapse gate (<50% median or < model floor -> DEGRADED_RUNNER!)
    const tel = checkTelemetryDegraded(readRunnerTelemetry(jdir));
    const laneGuess = jobLane(jobName, lanes, opts.laneHint);
    const collapse = checkRunnerDecodeCollapse({
      decode: [...(mf.decode || []), ...(ms.decode || [])],
      decode_2k: [...(mf.decode_2k || []), ...(ms.decode_2k || [])],
      decode_32k: [...(mf.decode_32k || []), ...(ms.decode_32k || [])],
    }, laneGuess, laneGuess ? lanes[laneGuess]?.decodeFloors : undefined);
    const runnerIsDegraded = tel.degraded || collapse.degraded;
    const degradedReasons = [...tel.reasons, ...collapse.reasons];
    if (runner && process.env.LOOM_DISTRO_TEST !== "1") {
      try {
        recordRunnerOutcome(runner, !runnerIsDegraded, {
          reason: runnerIsDegraded ? `DEGRADED_RUNNER: ${degradedReasons.join("; ")}` : undefined,
        });
      } catch {}
    }

    const outlierLog: NonNullable<ParsedJobVerdict["outliersDropped"]> = [];
    const metrics: ParsedJobVerdict["metrics"] = {};
    for (const k of [...new Set([...Object.keys(mf), ...Object.keys(ms)])].sort()) {
      const pd = pairedDelta(mf[k] || [], ms[k] || [], k, outlierLog);
      if (pd) metrics[k] = pd;
    }
    // Also pull c4 from summary.json (`c4:funnd` vs `c4:stagingnd`) if not in jsonl
    if (!metrics.c4) {
      const fC4 = parseSummaryC4(summary, "c4:funnd");
      const sC4 = parseSummaryC4(summary, "c4:stagingnd");
      if (fC4 && sC4) {
        const pd = pairedDelta([fC4], [sC4], "c4", outlierLog);
        if (pd) metrics.c4 = pd;
      }
    }

    // A/A calibration jobs (aa-*, aa-mn-*, aa-r*, aa-cal*, <lane>-aa-cal*) MUST NEVER be judged as candidates or queued to rig3!
    const isAaCalibration = /(?:^|[-_])aa[-_]/i.test(jobName) || /(?:^|[-_])aa[-_]/i.test(trialHint);
    // Verify from actual perf_*.jsonl rows whether `--seed` matched nonces were genuinely used (`"nonce": "seed ..."`)!
    const matchedNonce = [...funFiles, ...stgFiles].some((fp) => {
      try {
        return fs.readFileSync(fp, "utf-8").includes('"nonce": "seed ');
      } catch {
        return false;
      }
    });
    if (isAaCalibration) {
      out.push({
        jobDir: jdir, jobName, trialHint, runner, kind: "cal",
        decision: runnerIsDegraded ? "INFRA_ERROR" : "CAL_DATA",
        metrics,
        ...(outlierLog.length ? { outliersDropped: outlierLog } : {}),
        ...(runnerIsDegraded ? { telemetryDegraded: true, telemetryReasons: degradedReasons } : {}),
        winners: [],
        regressions: [],
        reason: runnerIsDegraded
          ? `DEGRADED_RUNNER (${runner || "?"}): ${degradedReasons.join("; ")}`
          : `A/A calibration data recorded (matchedNonce=${matchedNonce}; never judged as candidate)`,
      });
      continue;
    }

    const evalRes = evaluateDevlabPerfScreen(metrics, {
      runnerDegraded: runnerIsDegraded,
      matchedNonce,
    });
    out.push({
      jobDir: jdir, jobName, trialHint, runner, kind: "screen",
      decision: evalRes.decision,
      ...(runnerIsDegraded ? { telemetryDegraded: true, telemetryReasons: degradedReasons } : {}),
      metrics,
      ...(outlierLog.length ? { outliersDropped: outlierLog } : {}),
      ...(tel.degraded ? { telemetryDegraded: true, telemetryReasons: tel.reasons } : {}),
      winners: evalRes.winners,
      regressions: evalRes.regressions,
      reason: tel.degraded ? `DEGRADED (${tel.reasons.join("; ")})` : evalRes.reason,
    });
  }
  return out;
}

/**
 * Fail-closed batch ingestion: parses artifacts in `artDir`, writes `kind: "screen"` verdicts to
 * `experiments.jsonl` (deduplicated by runId+trial), updates `runRec.trials` verdicts/deltas, and
 * enqueues `PASS_TO_RIG3` winners into `rig3_confirm_queue.jsonl`.
 * Returns `ok: false` if 0 job verdicts were parsed (blocking PR cleanup!).
 */
/** The state directory (.loom-distro) a DevLab run's verdicts go to: its lane's devlab.lanes stateDir, else the ingesting workspace's. */
export function resolveLaneStateDir(
  workspace: string | undefined,
  defaultStateDir: string,
  lanes: DevlabConfig["lanes"] = {},
): string {
  return (workspace && lanes[workspace]?.stateDir) || defaultStateDir;
}

export const DEFAULT_TRADE_REBUILDS_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "neon_trade_rebuilds.jsonl",
);

export function ingestBatchArtifacts(opts: {
  runRec: DevlabRunRecord;
  artDir: string;
  experimentsJsonlPath: string;
  screenQueuePath?: string;
  confirmQueuePath?: string;
  tradeRebuildsPath?: string;
  /** devlab.lanes: the run's lane's handoff, kbench directory and confirm pattern, and every lane's job prefixes. */
  lanes?: DevlabConfig["lanes"];
  devices?: DevlabConfig["devices"];
}): {
  ok: boolean;
  parsedJobs: number;
  passers: ParsedJobVerdict[];
  verdicts: ParsedJobVerdict[];
  reason: string;
} {
  const lanes = opts.lanes ?? {};
  const laneName = opts.runRec.workspace && lanes[opts.runRec.workspace] ? opts.runRec.workspace : defaultDevlabLane(lanes);
  const lane = laneName ? lanes[laneName] : undefined;
  // Fast-path for packed `kbench` artifacts (`kbench_results.json`): ingest per-kernel times into
  // experiments.jsonl (kind="kbench") and write ready 4-rung manifests to the lane's kbenchDir.
  const kbFiles: string[] = [];
  if (fs.existsSync(opts.artDir)) {
    const stack = [opts.artDir];
    while (stack.length) {
      const cur = stack.pop()!;
      for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
        const fp = path.join(cur, ent.name);
        if (ent.isDirectory()) stack.push(fp);
        else if (ent.name === "kbench_results.json") kbFiles.push(fp);
      }
    }
  }
  if (kbFiles.length > 0) {
    const nowIso = new Date().toISOString();
    const outAgentDir = lane?.kbenchDir || "";
    if (outAgentDir) fs.mkdirSync(outAgentDir, { recursive: true });
    let kbCount = 0;
    const kbPassers: ParsedJobVerdict[] = [];
    for (const kf of kbFiles) {
      try {
        const doc = JSON.parse(fs.readFileSync(kf, "utf-8"));
        for (const r of (doc.results || [])) {
          kbCount += 1;
          const evRec = {
            ts: nowIso, backend: "devlab", kind: "kbench",
            batchId: opts.runRec.batchId, prNumber: opts.runRec.prNumber, runId: opts.runRec.runId,
            label: r.label, card: r.card, kernelName: r.kernelName, scenario: r.scenario,
            loads: r.loads, pathTaken: r.pathTaken, kbench: r.kbench, amdahl: r.amdahl,
            verdict: r.ladderPass ? "KBENCH_PASS" : (r.loads?.pass ? "KBENCH_NO_WIN" : "KBENCH_LOAD_FAIL"),
          };
          fs.mkdirSync(path.dirname(opts.experimentsJsonlPath), { recursive: true });
          fs.appendFileSync(opts.experimentsJsonlPath, JSON.stringify(evRec) + "\n", "utf-8");
          const slug = String(r.label || "cand").replace(/[^a-zA-Z0-9._-]/g, "-");
          if (outAgentDir) {
            fs.writeFileSync(path.join(outAgentDir, `${slug}.json`), JSON.stringify({
              loads: r.loads, pathTaken: r.pathTaken, kbench: r.kbench, amdahl: r.amdahl,
              meta: { label: r.label, card: r.card, ladderPass: Boolean(r.ladderPass), prNumber: opts.runRec.prNumber, ts: nowIso },
            }, null, 2) + "\n");
          }
          if (r.ladderPass) {
            kbPassers.push({
              jobName: `kbench-${r.label}`, trialHint: String(r.label), runner: Object.keys(opts.devices ?? {})[0],
              kind: "profile", decision: "PROFILE_OK", reason: `kbench pass speedup=${r.kbench?.measuredSpeedup}x amdahl=${r.amdahl?.amdahlGainPct}%`,
              metrics: [],
            });
            // Ladder passers the lane names (kbenchConfirm) go straight into the confirm queue at release priority.
            if (opts.confirmQueuePath && lane?.kbenchConfirm && new RegExp(lane.kbenchConfirm, "i").test(String(r.label || ""))) {
              fs.mkdirSync(path.dirname(opts.confirmQueuePath), { recursive: true });
              fs.appendFileSync(opts.confirmQueuePath, JSON.stringify({
                id: `confirm-kb-${slug}-${Date.now().toString(36)}`,
                name: String(r.label),
                card: r.card,
                focus: r.scenario || "all",
                source: "own",
                priority: "release",
                status: "pending",
                devlabGainNote: `kbench PASS: speedup=${r.kbench?.measuredSpeedup}x share=${r.amdahl?.kernelTimeSharePct}% amdahl=+${r.amdahl?.amdahlGainPct}%`,
                evidenceLadder: { loads: r.loads, pathTaken: r.pathTaken, kbench: r.kbench, amdahl: r.amdahl },
                enqueuedAt: nowIso,
              }) + "\n", "utf-8");
            }
          }
        }
      } catch {}
    }
    if (kbCount > 0) {
      return {
        ok: true,
        parsedJobs: kbCount,
        passers: kbPassers,
        verdicts: kbPassers,
        reason: `ingested ${kbCount} kbench result(s) (${kbPassers.length} ladder-pass)${outAgentDir ? ` -> ${outAgentDir}` : ""}`,
      };
    }
  }

  const verdicts = parseDevlabArtifactsDir(opts.artDir, { lanes, devices: opts.devices, laneHint: opts.runRec.workspace });
  if (verdicts.length === 0) {
    return { ok: false, parsedJobs: 0, passers: [], verdicts: [], reason: `no parseable summary.json/gates.json found in ${opts.artDir}` };
  }

  // Load screen_queue metadata (source tag, gated/gateCondition, & local pkg_dir for Stage-2 rig3 handoff!)
  const sqBySlug = new Map<string, { name: string; pkg_dir?: string; focus?: string; source?: "own" | "lead" | "sweep"; gated?: "yes" | "no"; gateCondition?: string | null }>();
  if (opts.screenQueuePath && fs.existsSync(opts.screenQueuePath)) {
    try {
      const sq = JSON.parse(fs.readFileSync(opts.screenQueuePath, "utf-8"));
      for (const c of sq.candidates || []) {
        if (c?.name) sqBySlug.set(slugifyCandidate(c.name), c);
      }
    } catch {}
  }

  // Dedupe against existing experiments.jsonl entries for this runId
  const existingKeys = new Set<string>();
  if (fs.existsSync(opts.experimentsJsonlPath)) {
    for (const ln of fs.readFileSync(opts.experimentsJsonlPath, "utf-8").split("\n")) {
      if (!ln.trim()) continue;
      try {
        const e = JSON.parse(ln);
        if (e.kind === "screen" && e.runId && e.label) existingKeys.add(`${e.runId}:${e.label}`);
      } catch {}
    }
  }

  const passers: ParsedJobVerdict[] = [];
  const nowIso = new Date().toISOString();
  fs.mkdirSync(path.dirname(opts.experimentsJsonlPath), { recursive: true });

  for (const v of verdicts) {
    // Match against runRec.trials by slug
    const hintSlug = slugifyCandidate(v.trialHint);
    const trialObj = opts.runRec.trials.find((t) => {
      const ts = slugifyCandidate(t.trial);
      return ts === hintSlug || hintSlug.includes(ts) || ts.includes(hintSlug);
    });
    const label = trialObj?.trial || v.trialHint;
    const sqInfo = sqBySlug.get(slugifyCandidate(label)) || sqBySlug.get(hintSlug);
    const source: "own" | "lead" | "sweep" = sqInfo?.source || "sweep";
    const gated: "yes" | "no" = sqInfo?.gated === "yes" || Boolean(sqInfo?.gateCondition) ? "yes" : "no";
    const gateCondition: string | null = sqInfo?.gateCondition ?? null;

    if (trialObj) {
      if (v.kind === "cal" || v.kind === "profile") {
        trialObj.verdict = v.decision === "INFRA_ERROR" ? "INFRA_ERROR" : "kept";
      } else if (v.decision === "TRADE") {
        trialObj.verdict = "TRADE";
      } else if (v.decision === "PASS_TO_RIG3") {
        trialObj.verdict = "PASS_TO_RIG3";
      } else if (v.decision === "GATES_PASS") {
        trialObj.verdict = "kept";
      } else if (v.decision === "INFRA_ERROR") {
        trialObj.verdict = "INFRA_ERROR";
      } else {
        trialObj.verdict = "rejected";
      }
      trialObj.ingestedAt = nowIso;
    }

    if (v.kind === "cal") {
      const dedupeKey = `cal:${opts.runRec.runId || opts.runRec.batchId}:${label}`;
      if (!existingKeys.has(dedupeKey)) {
        fs.appendFileSync(opts.experimentsJsonlPath, JSON.stringify({
          ts: nowIso,
          kind: "cal",
          backend: "devlab",
          lane: opts.runRec.workspace,
          label,
          batchId: opts.runRec.batchId,
          prNumber: opts.runRec.prNumber,
          runId: opts.runRec.runId,
          runner: v.runner,
          source: "cal",
          verdict: v.decision,
          metrics: v.metrics,
          reason: v.reason,
          artDir: v.jobDir,
        }) + "\n", "utf-8");
        existingKeys.add(dedupeKey);
      }
      continue;
    }

    const handoffPath = opts.runRec.workspace ? lanes[opts.runRec.workspace]?.handoff : undefined;
    if (v.kind === "screen" || handoffPath) {
      const dedupeKey = `${opts.runRec.runId || opts.runRec.batchId}:${label}`;
      if (!existingKeys.has(dedupeKey)) {
        const expRow = {
          ts: nowIso,
          kind: v.kind === "gates" ? "gates" : "screen",
          backend: "devlab",
          lane: opts.runRec.workspace,
          label,
          batchId: opts.runRec.batchId,
          prNumber: opts.runRec.prNumber,
          runId: opts.runRec.runId,
          runner: v.runner,
          source,
          gated,
          gateCondition,
          verdict: v.decision,
          winners: v.winners,
          regressions: v.regressions,
          metrics: v.metrics,
          reason: v.reason,
          artDir: v.jobDir,
        };
        fs.appendFileSync(opts.experimentsJsonlPath, JSON.stringify(expRow) + "\n", "utf-8");
        existingKeys.add(dedupeKey);
      }

      // A lane with a handoff gets one line per finished job there, never the trade or confirm queues.
      if (handoffPath) {
        fs.mkdirSync(path.dirname(handoffPath), { recursive: true });
        const line = `- ${nowIso} | PR#${opts.runRec.prNumber} | run=${opts.runRec.runId || "?"} | job=${v.jobName} | verdict=${v.decision} (${v.reason}) | runner=${v.runner || "?"} | artifacts=${v.jobDir}`;
        const prev = fs.existsSync(handoffPath) ? fs.readFileSync(handoffPath, "utf-8") : "";
        if (!prev.includes(`run=${opts.runRec.runId || "?"} | job=${v.jobName}`)) {
          fs.appendFileSync(handoffPath, line + "\n", "utf-8");
        }
      } else if (v.decision === "TRADE") {
        // User rule: clean rebuild first (remove the cost for all shapes); gate only if clean!
        const trPath = opts.tradeRebuildsPath || DEFAULT_TRADE_REBUILDS_PATH;
        fs.mkdirSync(path.dirname(trPath), { recursive: true });
        fs.appendFileSync(trPath, JSON.stringify({
          ts: nowIso,
          name: sqInfo?.name || label,
          batchId: opts.runRec.batchId,
          prNumber: opts.runRec.prNumber,
          runId: opts.runRec.runId,
          source,
          gated,
          gateCondition,
          winners: v.winners,
          regressions: v.regressions,
          instruction: TRADE_REBUILD_INSTRUCTION,
          reason: v.reason,
        }) + "\n", "utf-8");
      } else if (v.decision === "PASS_TO_RIG3") {
        passers.push(v);
        if (opts.confirmQueuePath && sqInfo?.pkg_dir) {
          fs.mkdirSync(path.dirname(opts.confirmQueuePath), { recursive: true });
          const confirmRow = {
            id: `cf-${opts.runRec.runId || opts.runRec.batchId}-${slugifyCandidate(label)}`,
            name: sqInfo.name || label,
            pkgDir: sqInfo.pkg_dir,
            focus: sqInfo.focus || "general",
            source,
            devlabBatchId: opts.runRec.batchId,
            devlabGainNote: v.reason,
            status: "pending",
          };
          fs.appendFileSync(opts.confirmQueuePath, JSON.stringify(confirmRow) + "\n", "utf-8");
        }
      }
    }
  }

  return {
    ok: true,
    parsedJobs: verdicts.length,
    passers,
    verdicts,
    reason: `ingested ${verdicts.length} job(s), ${passers.length} screen passer(s)`,
  };
}

export const DEFAULT_CONFIRM_QUEUE_PATH = path.join(
  os.homedir(), ".cache", "loom-harness", "devlab", "rig3_confirm_queue.jsonl",
);
