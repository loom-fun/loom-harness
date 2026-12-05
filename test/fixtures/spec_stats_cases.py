"""Known-answer suite for scripts/loom/spec_stats.py: calibration under the null, power against known shifts, and the
coupled acceptance at its exact values. Seeded throughout, so each run gives the same numbers.

usage: python3 spec_stats_cases.py   (one line per case; exit 1 on any failure)
"""
import math
import os
import random
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "loom"))
import spec_stats as S  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if not ok else ""))


def draw(r, p, n):
    ids = sorted(p)
    return r.choices(ids, weights=[p[i] for i in ids], k=n)


P = {0: 0.4, 1: 0.25, 2: 0.15, 3: 0.1, 4: 0.06, 5: 0.04}
r = random.Random(1)

# chi2_sf at textbook values.
for x, k, want in [(3.841, 1, 0.05), (11.070, 5, 0.05), (2.0, 4, math.exp(-1) * 2)]:
    check(f"chi2_sf({x}, {k})", abs(S.chi2_sf(x, k) - want) < 1e-3, S.chi2_sf(x, k))

# Calibration: two samples from the same p are rejected at about alpha (300 replications, alpha 0.05).
rej = sum(S.two_sample_chi2(draw(r, P, 400), draw(r, P, 400))[2] < 0.05 for _ in range(300)) / 300
check("chi-square under the null rejects at about alpha (0.05)", 0.02 <= rej <= 0.09, rej)

# Power: a shift of TV 0.05 between 4000-sample runs (the P0.1 size) is caught at alpha 0.001.
Q = dict(P)
Q[0], Q[5] = P[0] - 0.05, P[5] + 0.05
hits = sum(S.two_sample_chi2(draw(r, P, 4000), draw(r, Q, 4000))[2] < 0.001 for _ in range(50)) / 50
check("chi-square catches TV 0.05 at n=4000 (alpha 0.001)", hits >= 0.9, hits)

# TV with its bootstrap interval: covers the true 0.05 shift; for identical p the interval starts near 0.
t, lo, hi = S.tv_ci(draw(r, P, 4000), draw(r, Q, 4000), seed=3)
check("TV interval covers the true shift", lo <= 0.05 <= hi and hi - lo < 0.06, (t, lo, hi))
t, lo, hi = S.tv_ci(draw(r, P, 4000), draw(r, P, 4000), seed=3)
check("TV of identical distributions is small", hi < 0.05, (t, lo, hi))
check("TV interval is reproducible", S.tv_ci([1, 2, 2, 3] * 50, [1, 2, 3, 3] * 50, seed=9) == S.tv_ci([1, 2, 2, 3] * 50, [1, 2, 3, 3] * 50, seed=9))

# Randomized PIT: uniform when the tokens follow p, not when they follow a shifted q.
u = [S.pit(x, P, r.random()) for x in draw(r, P, 4000)]
check("PIT of samples from p is uniform (KS)", S.ks_uniform(u)[1] > 0.01, S.ks_uniform(u))
u = [S.pit(x, P, r.random()) for x in draw(r, Q, 4000)]
check("PIT of samples from a shifted q is not uniform (KS)", S.ks_uniform(u)[1] < 0.001, S.ks_uniform(u))
check("PIT of a token outside p's support falls in the remainder", 0.9 <= S.pit(99, {0: 0.9}, 0.5) <= 1.0)
check("KS of evenly spaced points is D = 1/(2n)", abs(S.ks_uniform([(i + 0.5) / 100 for i in range(100)])[0] - 0.005) < 1e-12)

# Coupled acceptance at known values: q = p always agrees; disjoint supports never; a point-mass q agrees with p's
# Gumbel-max exactly when p picks that token, i.e. with probability p(token).
check("coupled acceptance q = p is 1", S.coupled_accept(P, P, draws=2000) == 1.0)
check("coupled acceptance with disjoint supports is 0", S.coupled_accept({0: 0.5, 1: 0.5}, {2: 0.7, 3: 0.3}, draws=2000) == 0.0)
a = S.coupled_accept(P, {0: 1.0}, draws=20_000, seed=5)
check("coupled acceptance with a point-mass drafter is p(token)", abs(a - 0.4) < 0.015, a)
# Gumbel coupling is not a maximal coupling: it lies between (1 - TV) / (1 + TV) (Daliri et al. 2024, "Coupling without
# communication") and 1 - TV = sum min(p, q), the rejection-sampling rate. Here TV 0.1: between 0.818 and 0.9.
Q2 = {0: 0.3, 1: 0.35, 2: 0.15, 3: 0.1, 4: 0.06, 5: 0.04}
a = S.coupled_accept(P, Q2, draws=20_000, seed=6)
d = 0.5 * sum(abs(P[t] - Q2[t]) for t in P)
check("coupled acceptance lies between (1-TV)/(1+TV) and 1-TV", (1 - d) / (1 + d) - 0.015 <= a <= 1 - d + 0.015 and a < 1 - d - 0.01, (a, d))
# The Gumbel-max sample itself follows p.
g = random.Random(7)
picks = [S.gumbel_max({t: math.log(v) for t, v in P.items()}, {t: -math.log(-math.log(g.random())) for t in P}) for _ in range(4000)]
check("Gumbel-max samples follow p", S.two_sample_chi2(picks, draw(r, P, 4000))[2] > 0.001)

sys.exit(1 if fails else 0)
