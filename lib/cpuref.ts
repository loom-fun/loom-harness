/**
 * CPU-Reference Non-Inferiority Quality Gate (User 2026-12-03 09:10 PT Policy — Gufo Standard).
 *
 * Bit-exactness vs a previous build or vs llama.cpp GPU is NO LONGER required for prefill or decode.
 * Quality is judged against the high-precision llama.cpp CPU reference (`work/inkling2/bench/cpu_ref/`):
 *  - Multi-domain corpus (`corpus.json`, 4,568 positions): top-1 agreement, mean & p95 KLD, mean NLL.
 *  - Greedy 50 prompts (`greedy.json`) + tool fixtures (`tool_fixtures.json`).
 *  - Accepted when NON-INFERIOR (or better) than the current champion within noise.
 *  - Internal self-consistency (drafted == undrafted seed-for-seed, chunking, prefix-hit within one build)
 *    remains STRICTLY REQUIRED and unchanged.
 *  - Every candidate is labeled `exactness: "exact" | "non-exact"` with its CPU-reference numbers attached.
 */

export type CandidateExactness = "exact" | "non-exact";

export interface CpuRefMetrics {
  /** Fraction of corpus positions where argmax(model) == argmax(cpu_ref), in [0, 1]. */
  top1Agreement: number;
  /** Mean KL(cpu_ref || model) across corpus positions (nats). */
  meanKld: number;
  /** 95th-percentile KL(cpu_ref || model) across corpus positions (nats). */
  p95Kld?: number;
  /** Mean negative log-likelihood of cpu_ref top-1 / ground-truth tokens (nats). */
  meanNll: number;
  /** Number of positions evaluated (must be > 0). */
  positions: number;
  /** Fraction of greedy prompts passing quality/match bar, in [0, 1]. */
  greedyPassRate: number;
  /** Number of tool fixtures passing (out of toolTotal). */
  toolPassCount: number;
  toolTotal: number;
}

export interface CpuRefTolerances {
  /** Max allowed drop in top-1 agreement vs champion (default 0.005 = 0.5%). */
  maxTop1Drop: number;
  /** Max allowed increase in mean KLD vs champion (default 0.002 nats). */
  maxMeanKldIncrease: number;
  /** Max allowed increase in p95 KLD vs champion (default 0.01 nats). */
  maxP95KldIncrease: number;
  /** Max allowed increase in mean NLL vs champion (default 0.005 nats). */
  maxMeanNllIncrease: number;
  /** Max allowed drop in greedy pass rate vs champion (default 0.02 = 1/50 prompts). */
  maxGreedyDrop: number;
  /** Max allowed drop in tool fixture passes vs champion (default 0 = zero new tool failures). */
  maxToolDrop: number;
}

export const DEFAULT_CPU_REF_TOLERANCES: CpuRefTolerances = {
  maxTop1Drop: 0.005,
  maxMeanKldIncrease: 0.002,
  maxP95KldIncrease: 0.01,
  maxMeanNllIncrease: 0.005,
  maxGreedyDrop: 0.02,
  maxToolDrop: 0,
};

export interface CpuRefVerdict {
  verdict: "PASS" | "FAIL";
  nonInferior: boolean;
  exactness: CandidateExactness;
  reasons: string[];
  deltas: {
    top1Delta: number;
    meanKldDelta: number;
    p95KldDelta?: number;
    meanNllDelta: number;
    greedyDelta: number;
    toolDelta: number;
  };
  cand: CpuRefMetrics;
  champ: CpuRefMetrics;
}

/**
 * Judge candidate vs champion against the shared llama.cpp CPU reference.
 * Passes when candidate is non-inferior (or better) than champion within noise on ALL metrics.
 */
export function evaluateCpuRefNonInferiority(opts: {
  exactness: CandidateExactness;
  cand: CpuRefMetrics;
  champ: CpuRefMetrics;
  tolerances?: Partial<CpuRefTolerances>;
}): CpuRefVerdict {
  const tol: CpuRefTolerances = { ...DEFAULT_CPU_REF_TOLERANCES, ...(opts.tolerances || {}) };
  const { cand, champ } = opts;
  const reasons: string[] = [];

  if (cand.positions <= 0 || champ.positions <= 0) {
    reasons.push(`zero corpus positions evaluated (cand=${cand.positions}, champ=${champ.positions})`);
  }
  if (cand.toolTotal <= 0 || champ.toolTotal <= 0) {
    reasons.push(`zero tool fixtures evaluated (cand=${cand.toolTotal}, champ=${champ.toolTotal})`);
  }

  const top1Delta = round6(cand.top1Agreement - champ.top1Agreement);
  const meanKldDelta = round6(cand.meanKld - champ.meanKld);
  const p95KldDelta = (typeof cand.p95Kld === "number" && typeof champ.p95Kld === "number")
    ? round6(cand.p95Kld - champ.p95Kld)
    : undefined;
  const meanNllDelta = round6(cand.meanNll - champ.meanNll);
  const greedyDelta = round6(cand.greedyPassRate - champ.greedyPassRate);
  const toolDelta = cand.toolPassCount - champ.toolPassCount;

  if (top1Delta < -tol.maxTop1Drop) {
    reasons.push(`top-1 agreement dropped ${(top1Delta * 100).toFixed(2)}% (cand=${(cand.top1Agreement * 100).toFixed(2)}% vs champ=${(champ.top1Agreement * 100).toFixed(2)}%, max drop ${(tol.maxTop1Drop * 100).toFixed(2)}%)`);
  }
  if (meanKldDelta > tol.maxMeanKldIncrease) {
    reasons.push(`mean KLD increased +${meanKldDelta.toFixed(5)} (cand=${cand.meanKld.toFixed(5)} vs champ=${champ.meanKld.toFixed(5)}, max +${tol.maxMeanKldIncrease})`);
  }
  if (typeof p95KldDelta === "number" && p95KldDelta > tol.maxP95KldIncrease) {
    reasons.push(`p95 KLD increased +${p95KldDelta.toFixed(5)} (cand=${cand.p95Kld!.toFixed(5)} vs champ=${champ.p95Kld!.toFixed(5)}, max +${tol.maxP95KldIncrease})`);
  }
  if (meanNllDelta > tol.maxMeanNllIncrease) {
    reasons.push(`mean NLL increased +${meanNllDelta.toFixed(5)} (cand=${cand.meanNll.toFixed(5)} vs champ=${champ.meanNll.toFixed(5)}, max +${tol.maxMeanNllIncrease})`);
  }
  if (greedyDelta < -tol.maxGreedyDrop) {
    reasons.push(`greedy pass rate dropped ${(greedyDelta * 100).toFixed(2)}% (cand=${(cand.greedyPassRate * 100).toFixed(1)}% vs champ=${(champ.greedyPassRate * 100).toFixed(1)}%)`);
  }
  if (toolDelta < -tol.maxToolDrop) {
    reasons.push(`tool fixture regression: cand=${cand.toolPassCount}/${cand.toolTotal} vs champ=${champ.toolPassCount}/${champ.toolTotal}`);
  }

  const ok = reasons.length === 0;
  return {
    verdict: ok ? "PASS" : "FAIL",
    nonInferior: ok,
    exactness: opts.exactness,
    reasons,
    deltas: { top1Delta, meanKldDelta, ...(p95KldDelta !== undefined ? { p95KldDelta } : {}), meanNllDelta, greedyDelta, toolDelta },
    cand,
    champ,
  };
}

function round6(x: number): number {
  return Math.round(x * 1e6) / 1e6;
}
