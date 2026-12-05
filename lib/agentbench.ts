/**
 * Milestone-only agentic long-context benchmark parser & verifier (Harness Item L2).
 *
 * Consumes the flat JSON stdout summary emitted by `scripts/agent_longctx_bench.py`
 * (integrated from `claude/agentbench` @ 3cfd9e1; MIT, crediting loom-skills `bench_common.iter_sse_lines`
 * and lemonade-sdk/llamacpp-rocm `b1394` baseline).
 *
 * Per L6 measurement cost policy: run ONLY at milestones (baseline, pre-dev-release touching long-context paths,
 * at most ~daily), NEVER per-trial.
 */

export interface AgentBenchMetrics {
  decTpsGeomean?: number;
  incPfTpsGeomean?: number;
  ttft128kS?: number;
  dec128kTps?: number;
  prefixHitRatioMin?: number;
  prefixHitRatioMean?: number;
  correctnessOk?: boolean;
  draftAcc?: number;
  wallS?: number;
  raw: Record<string, unknown>;
}

export interface AgentBenchComparison {
  ok: boolean;
  regressed: string[];
  improved: string[];
  summary: string;
}

/** Parse the last flat JSON line printed to stdout by `scripts/agent_longctx_bench.py`. */
export function parseAgentBenchStdout(stdout: string): AgentBenchMetrics | undefined {
  const lines = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("{") && l.endsWith("}"));
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const r = JSON.parse(lines[i]) as Record<string, unknown>;
      const num = (k: string) => (typeof r[k] === "number" && Number.isFinite(r[k]) ? (r[k] as number) : undefined);
      return {
        decTpsGeomean: num("dec_tps_geomean"),
        incPfTpsGeomean: num("inc_pf_tps_geomean"),
        ttft128kS: num("ttft_128k_s"),
        dec128kTps: num("dec_128k_tps"),
        prefixHitRatioMin: num("prefix_hit_ratio_min"),
        prefixHitRatioMean: num("prefix_hit_ratio_mean") ?? num("prefix_hit_ratio"),
        correctnessOk: typeof r.correctness_ok === "boolean" ? r.correctness_ok : undefined,
        draftAcc: num("draft_acc"),
        wallS: num("wall_s"),
        raw: r,
      };
    } catch {
      // try previous line
    }
  }
  return undefined;
}

/**
 * Compare a candidate milestone L2 run against a baseline (noise floor default 3%, min prefix hit ratio 0.98).
 * Enforces both correctness (`correctness_ok !== false`, `prefix_hit_ratio_min >= 0.98`) and no-regression guards.
 */
export function compareAgentBenchMilestone(
  baseline: AgentBenchMetrics,
  candidate: AgentBenchMetrics,
  opts: { marginPct?: number; minPrefixHitRatio?: number } = {},
): AgentBenchComparison {
  const margin = opts.marginPct ?? 3.0;
  const minHit = opts.minPrefixHitRatio ?? 0.98;
  const regressed: string[] = [];
  const improved: string[] = [];

  if (candidate.correctnessOk === false) regressed.push("correctness_ok=false");
  if (candidate.prefixHitRatioMin !== undefined && candidate.prefixHitRatioMin < minHit) {
    regressed.push(`prefix_hit_ratio_min=${candidate.prefixHitRatioMin.toFixed(4)} (< ${minHit})`);
  }

  const checkHigher = (name: string, a?: number, b?: number) => {
    if (a === undefined || b === undefined || a <= 0) return;
    const pct = ((b - a) / a) * 100;
    if (pct < -margin) regressed.push(`${name} ${pct.toFixed(1)}% (${a.toFixed(2)} -> ${b.toFixed(2)})`);
    else if (pct > margin) improved.push(`${name} +${pct.toFixed(1)}% (${a.toFixed(2)} -> ${b.toFixed(2)})`);
  };
  const checkLower = (name: string, a?: number, b?: number) => {
    if (a === undefined || b === undefined || a <= 0) return;
    const pct = ((b - a) / a) * 100;
    if (pct > margin) regressed.push(`${name} +${pct.toFixed(1)}% slower (${a.toFixed(2)}s -> ${b.toFixed(2)}s)`);
    else if (pct < -margin) improved.push(`${name} ${pct.toFixed(1)}% faster (${a.toFixed(2)}s -> ${b.toFixed(2)}s)`);
  };

  checkHigher("dec_tps_geomean", baseline.decTpsGeomean, candidate.decTpsGeomean);
  checkHigher("inc_pf_tps_geomean", baseline.incPfTpsGeomean, candidate.incPfTpsGeomean);
  checkHigher("dec_128k_tps", baseline.dec128kTps, candidate.dec128kTps);
  checkLower("ttft_128k_s", baseline.ttft128kS, candidate.ttft128kS);

  const ok = regressed.length === 0;
  const summary = ok
    ? `L2 milestone PASS${improved.length ? `: ${improved.join(", ")}` : " (within margin)"}`
    : `L2 milestone REGRESSED: ${regressed.join("; ")}`;
  return { ok, regressed, improved, summary };
}
