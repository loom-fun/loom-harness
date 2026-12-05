"""Known-answer cases for scripts/loom/coupling_gap.py: the paper's toy example, identities at q = p, unbiasedness of
the rejection estimate, and a simulated coupled run against the Gumbel prediction. Seeded throughout.

usage: python3 coupling_gap_cases.py
"""
import itertools
import math
import os
import random
import sys

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "loom"))
import coupling_gap as C  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if not ok else ""))


# Sun et al. (ICLR 2025), two-token example (TV 1/3): token-wise E[tau] = 10/9, block verification 11/9.
p, q = {0: 1 / 3, 1: 2 / 3}, {0: 2 / 3, 1: 1 / 3}
er = eb = 0.0
for x in itertools.product([0, 1], repeat=2):
    w = q[x[0]] * q[x[1]]
    st = {"x": list(x), "p": [p, p, p], "q": [q, q]}
    er += w * (C.rejection_expected(st) - 1)
    eb += w * (C.block_expected(st) - 1)
check("paper's toy example: token-wise 10/9", abs(er - 10 / 9) < 1e-12, er)
check("paper's toy example: block 11/9", abs(eb - 11 / 9) < 1e-12, eb)

# q = p: every method accepts the whole block.
P = {0: 0.5, 1: 0.3, 2: 0.2}
st = {"x": [1, 0, 2], "p": [P] * 4, "q": [P] * 3, "accepted": 3, "cls": "prose"}
check("q = p: rejection accepts all", C.rejection_expected(st) == 4.0)
check("q = p: block accepts all", abs(C.block_expected(st) - 4.0) < 1e-12)
check("q = p: gumbel accepts all", C.gumbel_expected(st, draws=500) == 4.0)

# Rejection on realized drafts x ~ q is unbiased for 1 + sum_k a^k, a = sum min(p, q); block is never below it.
Q = {0: 0.3, 1: 0.45, 2: 0.25}
a = sum(min(P[t], Q[t]) for t in P)
r = random.Random(4)
sts = [{"x": r.choices([0, 1, 2], weights=[Q[0], Q[1], Q[2]], k=3), "p": [P] * 4, "q": [Q] * 3} for _ in range(20_000)]
mr = sum(C.rejection_expected(s) for s in sts) / len(sts)
mb = sum(C.block_expected(s) for s in sts) / len(sts)
check("rejection estimate is unbiased for 1 + a + a^2 + a^3", abs(mr - (1 + a + a * a + a ** 3)) < 0.02, (mr, a))
check("block is at least token-wise", mb >= mr - 0.005, (mb, mr))


# A simulated coupled run (shared Gumbel per row and token): its measured mean matches the Gumbel prediction.
def coupled_step(r):
    acc = 0
    for _ in range(3):
        g = {t: -math.log(-math.log(r.random())) for t in P}
        x = max(Q, key=lambda t: math.log(Q[t]) + g[t])
        y = max(P, key=lambda t: math.log(P[t]) + g[t])
        if x != y:
            break
        acc += 1
    return acc


r = random.Random(8)
meas = [coupled_step(r) + 1.0 for _ in range(20_000)]
pred = C.gumbel_expected({"x": [0, 0, 0], "p": [P] * 4, "q": [Q] * 3}, draws=20_000, seed=2)
check("simulated coupled run matches the Gumbel prediction", abs(sum(meas) / len(meas) - pred) < 0.03, (sum(meas) / len(meas), pred))

# The report: per class, ratio with a bootstrap interval, and the +5% flag on its lower end.
steps = [dict(s, accepted=coupled_step(r), cls="prose") for s in sts[:600]]
rep = C.report(steps, seed=1, topk=0)["prose"]
v, lo, hi = rep["rejection"]["vs_measured_pct"]
check("report: rejection vs measured has an interval around its value", lo <= v <= hi and rep["steps"] == 600, rep["rejection"])
check("report: the gate flag follows the interval's lower end", rep["rejection"]["clears_gate"] == (lo >= 5.0))
check("report is reproducible", C.report(steps, seed=1) == C.report(steps, seed=1))
# The sampler's top-k: top-2 of P renormalized changes the rejection figure; full vocabulary leaves P as is.
check("top-k truncation renormalizes", C.S.truncate(P, 2) == {0: 0.5 / 0.8, 1: 0.3 / 0.8} and C.S.truncate(P, 0) == P)
r2 = C.report(steps, seed=1, topk=2)
check("report under top-2 differs from full vocabulary and says which", r2["target_topk"] == 2 and C.report(steps, seed=1, topk=0)["target_topk"] == "full vocabulary"
      and r2["prose"]["rejection"]["tokens_per_step"] != rep["rejection"]["tokens_per_step"])

sys.exit(1 if fails else 0)
