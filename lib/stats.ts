/**
 * Small statistics for deciding whether a benchmark difference is real.
 *
 * A change inside the measured noise is reported as noise, so nobody claims a
 * 0.3% win. Runs are scheduled ABBA so slow drift (thermal, clocks) lands on
 * both arms equally.
 */

export const median = (xs: number[]): number => {
  if (xs.length === 0) return NaN;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/** Median absolute deviation as a percent of the median. */
export const madPct = (xs: number[]): number => {
  if (xs.length < 2) return 0;
  const m = median(xs);
  return m === 0 ? 0 : (median(xs.map((x) => Math.abs(x - m))) / Math.abs(m)) * 100;
};

export type Verdict = "better" | "worse" | "noise";

export interface Comparison {
  base: number;
  cand: number;
  deltaPct: number;
  /** The smallest delta that would count, in percent. */
  noisePct: number;
  verdict: Verdict;
  n: [number, number];
}

/**
 * Compare candidate against base. `higherIsBetter` is true for tokens/s and
 * false for milliseconds. The noise threshold is the larger of the configured
 * floor and twice the larger arm's MAD, so a jittery measurement needs a
 * bigger difference to count.
 */
export function compare(base: number[], cand: number[], opts: { floorPct: number; higherIsBetter: boolean }): Comparison {
  const b = median(base);
  const c = median(cand);
  const deltaPct = b === 0 ? NaN : ((c - b) / Math.abs(b)) * 100;
  const noisePct = Math.max(opts.floorPct, 2 * Math.max(madPct(base), madPct(cand)));
  let verdict: Verdict = "noise";
  if (Number.isFinite(deltaPct) && Math.abs(deltaPct) > noisePct) {
    verdict = deltaPct > 0 === opts.higherIsBetter ? "better" : "worse";
  }
  return { base: b, cand: c, deltaPct, noisePct, verdict, n: [base.length, cand.length] };
}

/** ABBA ordering for `rounds` rounds of two arms: A B B A A B B A ... */
export function abba(rounds: number): Array<"A" | "B"> {
  const out: Array<"A" | "B"> = [];
  for (let i = 0; i < rounds; i++) {
    const flip = i % 2 === 1;
    out.push(flip ? "B" : "A", flip ? "A" : "B");
  }
  return out;
}

/** Metrics where lower is better. Everything else is treated as higher-is-better. */
const LOWER_IS_BETTER = /(_ms|_us|_s|latency|ttft|step|time|vgpr|lds|bytes)$/i;
export const higherIsBetter = (metric: string): boolean => !LOWER_IS_BETTER.test(metric);

/* ------------------------------------------------------------------------------------------ */
/* Paired comparison: the decision rule loom_try uses.                                         */
/* ------------------------------------------------------------------------------------------ */

/** A small deterministic PRNG, so the same data always gives the same interval. */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* Student's t distribution, for intervals that are honest at small sample sizes. */

function logGamma(x: number): number {
  const c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
  let y = x;
  const tmp = x + 5.5 - (x + 0.5) * Math.log(x + 5.5);
  let ser = 1.000000000190015;
  for (const ci of c) ser += ci / ++y;
  return -tmp + Math.log((2.5066282746310005 * ser) / x);
}

/** Continued fraction for the regularized incomplete beta function (Numerical Recipes betacf). */
function betacf(a: number, b: number, x: number): number {
  const FPMIN = 1e-300;
  let c = 1;
  let d = 1 - ((a + b) * x) / (a + 1);
  if (Math.abs(d) < FPMIN) d = FPMIN;
  d = 1 / d;
  let h = d;
  for (let m = 1; m <= 300; m++) {
    const m2 = 2 * m;
    let aa = (m * (b - m) * x) / ((a - 1 + m2) * (a + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    h *= d * c;
    aa = (-(a + m) * (a + b + m) * x) / ((a + m2) * (a + 1 + m2));
    d = 1 + aa * d;
    if (Math.abs(d) < FPMIN) d = FPMIN;
    c = 1 + aa / c;
    if (Math.abs(c) < FPMIN) c = FPMIN;
    d = 1 / d;
    const del = d * c;
    h *= del;
    if (Math.abs(del - 1) < 3e-14) break;
  }
  return h;
}

function incompleteBeta(a: number, b: number, x: number): number {
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  const bt = Math.exp(logGamma(a + b) - logGamma(a) - logGamma(b) + a * Math.log(x) + b * Math.log(1 - x));
  return x < (a + 1) / (a + b + 2) ? (bt * betacf(a, b, x)) / a : 1 - (bt * betacf(b, a, 1 - x)) / b;
}

/** P(T <= t) for Student's t with `df` degrees of freedom. */
export function tCdf(t: number, df: number): number {
  const x = df / (df + t * t);
  const tail = 0.5 * incompleteBeta(df / 2, 0.5, x);
  return t >= 0 ? 1 - tail : tail;
}

/** The t such that P(T <= t) = p, by bisection (p in (0.5, 1)). */
export function tQuantile(p: number, df: number): number {
  let lo = 0;
  let hi = 1;
  while (tCdf(hi, df) < p) hi *= 2;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (tCdf(mid, df) < p) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

export type PairedVerdict = Verdict | "inconclusive";

export interface PairedComparison {
  base: number;
  cand: number;
  /** Geometric-mean change of the candidate against the baseline, in percent (raw metric orientation). */
  deltaPct: number;
  ciLowPct: number;
  ciHighPct: number;
  /** Half the width of the interval: the smallest effect this measurement could resolve. */
  resolvablePct: number;
  pairs: number;
  verdict: PairedVerdict;
}

/**
 * Compare candidate against base round by round. Each round ran both arms close together (ABBA), so the
 * per-round ratio cancels drift that a comparison of the two arms' medians would not. The decision:
 *
 *   better/worse  the t-interval (95% by default) of the mean log ratio excludes zero in that direction, and the
 *                 change is larger than the floor
 *   noise         the interval is narrow enough (half-width within the floor) to say nothing larger than the
 *                 floor is happening, or the change is below the floor
 *   inconclusive  the interval is wider than the floor and still includes zero: the data cannot decide
 *
 * "Inconclusive" is the honest answer when spread is large; the caller runs more rounds instead of guessing.
 */
export function comparePaired(
  base: number[],
  cand: number[],
  opts: { floorPct: number; higherIsBetter: boolean; confidence?: number; minPairs?: number },
): PairedComparison {
  const n = Math.min(base.length, cand.length);
  const minPairs = opts.minPairs ?? 3;
  const empty = (verdict: PairedVerdict): PairedComparison => ({ base: median(base), cand: median(cand), deltaPct: NaN, ciLowPct: NaN, ciHighPct: NaN, resolvablePct: Infinity, pairs: n, verdict });
  if (n < minPairs) return empty("inconclusive");
  const logs: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!(base[i] > 0) || !(cand[i] > 0)) return empty("inconclusive");
    logs.push(Math.log(cand[i] / base[i]));
  }
  const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
  // A paired t-interval on the log ratios: at small n the t quantile is large (9.9 for 3 pairs at 99%), so only
  // very consistent pairs decide early. A percentile bootstrap at n = 3 is roughly min..max of the ratios, which
  // would call "3 of 3 positive" significant when a sign test gives p = 0.25.
  const m = mean(logs);
  const sd = Math.sqrt(logs.reduce((acc, x) => acc + (x - m) ** 2, 0) / (n - 1));
  const half = tQuantile(1 - (1 - (opts.confidence ?? 0.95)) / 2, n - 1) * (sd / Math.sqrt(n));
  const lo = m - half;
  const hi = m + half;
  const pct = (x: number) => (Math.exp(x) - 1) * 100;
  const deltaPct = pct(m);
  const ciLowPct = pct(lo);
  const ciHighPct = pct(hi);
  const resolvablePct = (ciHighPct - ciLowPct) / 2;
  const excludesZero = ciLowPct > 0 || ciHighPct < 0;
  let verdict: PairedVerdict;
  if (excludesZero && Math.abs(deltaPct) > opts.floorPct) {
    verdict = deltaPct > 0 === opts.higherIsBetter ? "better" : "worse";
  } else if (resolvablePct <= opts.floorPct || (excludesZero && Math.abs(deltaPct) <= opts.floorPct)) {
    verdict = "noise";
  } else verdict = "inconclusive";
  return { base: median(base), cand: median(cand), deltaPct, ciLowPct, ciHighPct, resolvablePct, pairs: n, verdict };
}
