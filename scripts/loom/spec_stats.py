"""Statistics for the end-to-end speculative decoding test (quality spec P0.1): drafted against undrafted output at T=1.

Drafting in the Inkling kit keeps a proposal only when it equals the target's own sample, whose noise is keyed by (seed,
position[, token]); so drafted output is meant to equal undrafted output seed for seed, and these tests are the backstop
for divergences that are not near-ties:
  two_sample_chi2   token (or token-pair) counts, drafted against undrafted
  tv / tv_ci        total variation with a seeded bootstrap interval
  pit / ks_uniform  randomized PIT of each sampled token under the target's p (verify readback), uniform when the
                    samples follow p, judged by Kolmogorov-Smirnov
  coupled_accept    the acceptance a Gumbel-coupled drafter should reach: P(argmax(log q + g) = argmax(log p + g)) with
                    one Gumbel draw per token id shared by both. Not the rejection-sampling sum of min(p, q) = 1 - TV:
                    Gumbel coupling is not maximal, and lies between (1 - TV) / (1 + TV) and 1 - TV
Pure Python and seeded: every result is reproducible.
"""
import math
import random
from collections import Counter


def chi2_sf(x, k):
    """P(X > x) for a chi-square with k degrees of freedom (regularized upper incomplete gamma)."""
    if x <= 0 or k <= 0:
        return 1.0
    a, z = k / 2.0, x / 2.0
    if z < a + 1:
        term = total = 1.0 / a
        n = 0
        while abs(term) > 1e-15 * abs(total) and n < 10_000:
            n += 1
            term *= z / (a + n)
            total += term
        return max(0.0, 1.0 - total * math.exp(-z + a * math.log(z) - math.lgamma(a)))
    tiny = 1e-300
    b = z + 1.0 - a
    c, d = 1.0 / tiny, 1.0 / b
    h = d
    for i in range(1, 10_000):
        an = -i * (i - a)
        b += 2.0
        d = an * d + b
        d = tiny if abs(d) < tiny else d
        c = b + an / c
        c = tiny if abs(c) < tiny else c
        d = 1.0 / d
        delta = d * c
        h *= delta
        if abs(delta - 1.0) < 1e-15:
            break
    return min(1.0, math.exp(-z + a * math.log(z) - math.lgamma(a)) * h)


def two_sample_chi2(xs, ys, min_expected=5):
    """(statistic, dof, p) for two samples of categories; sparse categories are pooled into one."""
    cx, cy = Counter(xs), Counter(ys)
    nx, ny = len(xs), len(ys)
    if not nx or not ny:
        return 0.0, 0, 1.0
    cats, other = [], [0, 0]
    for c in set(cx) | set(cy):
        tot = cx[c] + cy[c]
        if min(tot * nx, tot * ny) / (nx + ny) < min_expected:
            other[0] += cx[c]
            other[1] += cy[c]
        else:
            cats.append((cx[c], cy[c]))
    if sum(other):
        cats.append(tuple(other))
    if len(cats) < 2:
        return 0.0, 0, 1.0
    stat = 0.0
    for a, b in cats:
        ea, eb = (a + b) * nx / (nx + ny), (a + b) * ny / (nx + ny)
        stat += (a - ea) ** 2 / ea + (b - eb) ** 2 / eb
    return stat, len(cats) - 1, chi2_sf(stat, len(cats) - 1)


def tv(xs, ys):
    cx, cy = Counter(xs), Counter(ys)
    return 0.5 * sum(abs(cx[c] / len(xs) - cy[c] / len(ys)) for c in set(cx) | set(cy))


def tv_ci(xs, ys, level=0.95, boots=1000, seed=0):
    """(tv, low, high): percentile bootstrap, each sample resampled on its own."""
    r = random.Random(seed)
    vals = sorted(tv(r.choices(xs, k=len(xs)), r.choices(ys, k=len(ys))) for _ in range(boots))
    lo = vals[int((1 - level) / 2 * boots)]
    hi = vals[min(boots - 1, int((1 + level) / 2 * boots))]
    return tv(xs, ys), lo, hi


def pit(token, p, u):
    """Randomized PIT of a sampled token under p ({id: prob}, ordered by id): F(token-) + u * p(token). A token outside
    p's support gets its mass from the remainder (1 - sum p), placed after every listed id."""
    below = 0.0
    for t in sorted(p):
        if t == token:
            return below + u * p[t]
        below += p[t]
    return below + u * max(0.0, 1.0 - below)


def ks_uniform(us):
    """(D, p) of the one-sample Kolmogorov-Smirnov test against U(0, 1) (asymptotic p with Stephens' correction)."""
    n = len(us)
    if not n:
        return 0.0, 1.0
    s = sorted(us)
    d = max(max((i + 1) / n - x, x - i / n) for i, x in enumerate(s))
    lam = (math.sqrt(n) + 0.12 + 0.11 / math.sqrt(n)) * d
    p = 2 * sum((-1) ** (k - 1) * math.exp(-2 * k * k * lam * lam) for k in range(1, 101))
    return d, min(1.0, max(0.0, p))


def truncate(p, k):
    """The sampler's top-k (k 0 or None: the full distribution), renormalized. The Inkling kit samples top_k 0 as top-64."""
    if not k or len(p) <= k:
        return dict(p)
    top = sorted(p, key=lambda t: -p[t])[:k]
    z = sum(p[t] for t in top)
    return {t: p[t] / z for t in top}


def gumbel_max(logw, g):
    return max(logw, key=lambda t: logw[t] + g[t])


def coupled_accept(p, q, draws=20_000, seed=0):
    """Monte Carlo P(argmax(log q + g) = argmax(log p + g)), g one Gumbel per token id shared by drafter and target.
    p and q are {id: prob}; ids missing from one side have probability 0 there."""
    r = random.Random(seed)
    ids = sorted(set(p) | set(q))
    lp = {t: math.log(p[t]) if p.get(t, 0) > 0 else -math.inf for t in ids}
    lq = {t: math.log(q[t]) if q.get(t, 0) > 0 else -math.inf for t in ids}
    hit = 0
    for _ in range(draws):
        g = {t: -math.log(-math.log(r.random() or 1e-300)) for t in ids}
        hit += gumbel_max(lp, g) == gumbel_max(lq, g)
    return hit / draws
