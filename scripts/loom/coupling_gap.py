"""How much acceptance the Gumbel-coupled drafter leaves on the table (quality spec P0.1 follow-up, 2026-11-24).

Input: verify steps from a drafted run with the q27 readback hooks. For each step, its drafted tokens x_1..x_d, the
drafter's q_i (top-64) and the target's p_i (verify rows 1..d+1, rejected rows included) along the drafted path, and
the measured accepted length. Per step, expected tokens per verify step under:
  measured   the coupled drafter as run: accepted + 1
  gumbel     the shared-noise prediction: 1 + sum_k prod_{i<=k} c_i, c_i = spec_stats.coupled_accept(p_i, q_i)
  rejection  token-wise rejection sampling on the same drafts: 1 + sum_k prod_{i<=k} min(1, p_i(x_i) / q_i(x_i))
             (unbiased for 1 + sum_k prod sum-min(p_i, q_i), since a Gumbel-max draft is distributed as q_i)
  block      block verification (Sun et al., ICLR 2025, Algorithm 2) on the same drafts: E[tau] + 1
The target's distribution is taken through the sampler's top-k (report(topk=64) as the kit samples top_k 0 today,
topk=0 for the full vocabulary), so each option is evaluated under either sampler; the measured column is whatever the
run used. Same step time for all (the sampling work differs by a few kernels), so a ratio of tokens per step is the tps change.

A step: {"x": [ids], "p": [{id: prob}] * (d+1), "q": [{id: prob}] * d, "q_tail": [mass past the top-k] * d,
         "accepted": n, "cls": "prose" | "code"}
"""
import json
import random
import sys

import spec_stats as S


def rejection_expected(st):
    e, run = 1.0, 1.0
    for x, p, q in zip(st["x"], st["p"], st["q"]):
        run *= min(1.0, p.get(x, 0.0) / q[x]) if q.get(x, 0.0) > 0 else 0.0
        e += run
    return e


def block_expected(st):
    """Algorithm 2: weights w_i = min(w_{i-1} p_i(x_i) / q_i(x_i), 1); h_i = S_i / (S_i + 1 - w_i) with
    S_i = sum_x max(w_i p_{i+1}(x) - q_{i+1}(x), 0) for i < d, h_d = w_d; tau = the largest i with eta_i <= h_i
    (eta independent uniforms), so P(tau = i) = h_i prod_{j>i} (1 - h_j)."""
    d = len(st["x"])
    w, h = 1.0, []
    for i in range(1, d + 1):
        x, p, q = st["x"][i - 1], st["p"][i - 1], st["q"][i - 1]
        w = min(w * p.get(x, 0.0) / q[x], 1.0) if q.get(x, 0.0) > 0 else 0.0
        if i == d:
            h.append(w)
        else:
            pn, qn = st["p"][i], st["q"][i]
            s = sum(max(w * pn.get(t, 0.0) - qn.get(t, 0.0), 0.0) for t in set(pn) | set(qn))
            h.append(s / (s + 1.0 - w) if s + 1.0 - w > 0 else 1.0)
    e = 0.0
    for i in range(1, d + 1):
        pr = h[i - 1]
        for j in range(i + 1, d + 1):
            pr *= 1.0 - h[j - 1]
        e += i * pr
    return e + 1.0


def gumbel_expected(st, draws=4000, seed=0):
    e, run = 1.0, 1.0
    for i, (p, q) in enumerate(zip(st["p"], st["q"])):
        run *= S.coupled_accept(p, q, draws=draws, seed=seed + i)
        e += run
    return e


def ratio_ci(num, den, boots=1000, seed=0, level=0.95):
    """sum(num) / sum(den) - 1 over steps, with a percentile bootstrap over steps: (value, low, high)."""
    r = random.Random(seed)
    n = len(num)
    val = sum(num) / sum(den) - 1
    vals = []
    for _ in range(boots):
        idx = [r.randrange(n) for _ in range(n)]
        vals.append(sum(num[i] for i in idx) / sum(den[i] for i in idx) - 1)
    vals.sort()
    return val, vals[int((1 - level) / 2 * boots)], vals[min(boots - 1, int((1 + level) / 2 * boots))]


def report(steps, seed=0, gate_pct=5.0, topk=64):
    steps = [dict(s, p=[S.truncate(r, topk) for r in s["p"]]) for s in steps]
    out = {"target_topk": topk or "full vocabulary"}
    for cls in sorted({s["cls"] for s in steps}):
        ss = [s for s in steps if s["cls"] == cls]
        meas = [s["accepted"] + 1.0 for s in ss]
        row = {"steps": len(ss), "measured_tokens_per_step": sum(meas) / len(ss),
               "q_tail_max": max((t for s in ss for t in s.get("q_tail", [])), default=0.0)}
        for name, f in [("gumbel", lambda s: gumbel_expected(s, seed=seed)), ("rejection", rejection_expected), ("block", block_expected)]:
            vals = [f(s) for s in ss]
            v, lo, hi = ratio_ci(vals, meas, seed=seed)
            row[name] = {"tokens_per_step": sum(vals) / len(ss), "vs_measured_pct": [100 * v, 100 * lo, 100 * hi],
                         "clears_gate": 100 * lo >= gate_pct}
        out[cls] = row
    return out


if __name__ == "__main__":
    steps = [json.loads(l) for l in open(sys.argv[1])]
    for s in steps:   # JSON keys are strings
        s["p"] = [{int(k): v for k, v in r.items()} for r in s["p"]]
        s["q"] = [{int(k): v for k, v in r.items()} for r in s["q"]]
    k = int(sys.argv[sys.argv.index("--topk") + 1]) if "--topk" in sys.argv else 64
    print(json.dumps(report(steps, topk=k), indent=1))
