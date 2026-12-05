"""Next-token distribution comparison between two log-prob sources (quality spec P1.1, 2026-11-24).

A source is either
  - a llama-perplexity --kl-divergence-base file ("_logits_", u32 n_ctx, i32 n_vocab, i32 n_chunk, i32 tokens[n_ctx *
    n_chunk], then per chunk n_ctx - 1 - n_ctx/2 rows of nv = 2 * ((n_vocab + 1) / 2) + 4 uint16: f32 scale, f32 min
    log-prob, then the log-prob of each token as min + scale * u; llama.cpp tools/perplexity/perplexity.cpp), or
  - a Loom f32 dump: DIR/rows.f32 ([rows, n_vocab] f32 logits) with DIR/rows.json {"n_ctx", "n_vocab", "tokens",
    "rows": [[chunk, pos, path], ...]}, path "prefill" or "decode".
plus an optional manifest {"name", "high_precision": bool, "build", "command"} (SOURCE.manifest.json or DIR/manifest.json).

Rows are matched by (chunk, position), where the row at position j predicts token j + 1. Per row: KLD(ref || cand) with
llama.cpp's convention (reference tokens below -16 nats skipped), whether the top-1 agrees, and the change in the true
token's probability. Reported: mean, p99, p99.9 and max KLD, same-top-1 with a Wilson interval, mean and max |dp|,
per path and per position bucket, each against a floor report (the same tool on two references, e.g. llama.cpp ROCm
against Vulkan) when given.

usage: kld.py REF CAND [--floor FLOOR.json] [--out OUT.json] [--buckets 2048,3072,4096]
"""
import argparse
import json
import math
import os

import numpy as np


def _manifest(path):
    for m in (path + ".manifest.json", os.path.join(path, "manifest.json")):
        if os.path.isfile(m):
            return json.load(open(m))
    return {}


class LlamaBase:
    def __init__(self, path):
        with open(path, "rb") as f:
            if f.read(8) != b"_logits_":
                raise ValueError(f"{path}: not a llama-perplexity log-prob file")
            self.n_ctx = int(np.frombuffer(f.read(4), "<u4")[0])
            self.n_vocab, self.n_chunk = (int(x) for x in np.frombuffer(f.read(8), "<i4"))
            self.tokens = np.frombuffer(f.read(4 * self.n_ctx * self.n_chunk), "<i4").reshape(self.n_chunk, self.n_ctx)
            off = f.tell()
        self.nv = 2 * ((self.n_vocab + 1) // 2) + 4
        self.first = self.n_ctx // 2
        self.per_chunk = self.n_ctx - 1 - self.first
        self.data = np.memmap(path, "<u2", "r", offset=off, shape=(self.n_chunk, self.per_chunk, self.nv))
        self.manifest = _manifest(path)

    def keys(self):
        return [(c, self.first + i, "prefill") for c in range(self.n_chunk) for i in range(self.per_chunk)]

    def logprobs(self, chunk, pos):
        row = self.data[chunk, pos - self.first]
        scale, lo = np.frombuffer(row[:4].tobytes(), "<f4")
        return lo + scale * row[4:4 + self.n_vocab].astype(np.float64)

    def resolution(self, chunk, pos):
        return float(np.frombuffer(self.data[chunk, pos - self.first][:2].tobytes(), "<f4")[0])


class LoomDump:
    def __init__(self, path):
        meta = json.load(open(os.path.join(path, "rows.json")))
        self.n_ctx, self.n_vocab = meta["n_ctx"], meta["n_vocab"]
        self.tokens = np.asarray(meta["tokens"], dtype=np.int64).reshape(-1, self.n_ctx)
        self.rows = [tuple(r) for r in meta["rows"]]
        self.index = {(c, p): i for i, (c, p, _) in enumerate(self.rows)}
        self.data = np.memmap(os.path.join(path, "rows.f32"), "<f4", "r", shape=(len(self.rows), self.n_vocab))
        self.manifest = _manifest(path)

    def keys(self):
        return list(self.rows)

    def logprobs(self, chunk, pos):
        x = self.data[self.index[(chunk, pos)]].astype(np.float64)
        m = x.max()
        return x - (m + math.log(np.exp(x - m).sum()))

    def resolution(self, chunk, pos):
        return 0.0


def open_source(path):
    return LoomDump(path) if os.path.isdir(path) else LlamaBase(path)


def wilson(k, n, z=1.96):
    if not n:
        return 0.0, 1.0
    p = k / n
    d = 1 + z * z / n
    c = (p + z * z / (2 * n)) / d
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / d
    return (0.0 if k == 0 else max(0.0, c - h)), (1.0 if k == n else min(1.0, c + h))


def row_stats(ref_lp, cand_lp, tok):
    """(kld, same_top1, dp) for one position: llama.cpp's sum over reference log-probs above -16 nats."""
    keep = ref_lp > -16.0
    p = np.exp(ref_lp[keep])
    kld = float((p * (ref_lp[keep] - cand_lp[keep])).sum())
    return max(0.0, kld), int(ref_lp.argmax()) == int(cand_lp.argmax()), float(math.exp(cand_lp[tok]) - math.exp(ref_lp[tok]))


def summarize(rows):
    if not rows:
        return {"n": 0}
    k = np.array([r[0] for r in rows])
    same = sum(r[1] for r in rows)
    dp = np.array([abs(r[2]) for r in rows])
    lo, hi = wilson(same, len(rows))
    return {"n": len(rows), "mean_kld": float(k.mean()), "p99_kld": float(np.quantile(k, 0.99)),
            "p999_kld": float(np.quantile(k, 0.999)), "max_kld": float(k.max()),
            "same_top1": same / len(rows), "same_top1_ci": [lo, hi], "mean_abs_dp": float(dp.mean()), "max_abs_dp": float(dp.max())}


def compare(ref, cand, buckets=(2048, 3072, 4096)):
    if ref.n_vocab != cand.n_vocab or ref.n_ctx != cand.n_ctx:
        raise ValueError(f"sources differ: vocab {ref.n_vocab} vs {cand.n_vocab}, n_ctx {ref.n_ctx} vs {cand.n_ctx}")
    rkeys = {(c, p) for c, p, _ in ref.keys()}
    rows, missing, token_mismatch = {}, 0, 0
    for c, p, path in cand.keys():
        if (c, p) not in rkeys:
            missing += 1
            continue
        if c >= len(ref.tokens) or c >= len(cand.tokens) or not np.array_equal(ref.tokens[c], cand.tokens[c]):
            token_mismatch += 1
            continue
        tok = int(ref.tokens[c][p + 1])
        b = next((f"<{x}" for x in buckets if p < x), f">={buckets[-1]}")
        rows.setdefault((path, b), []).append(row_stats(ref.logprobs(c, p), cand.logprobs(c, p), tok))
    allrows = [r for v in rows.values() for r in v]
    out = {"all": summarize(allrows), "rows_not_in_reference": missing, "chunks_with_other_tokens": token_mismatch}
    for path in sorted({k[0] for k in rows}):
        out[path] = summarize([r for (pa, _), v in rows.items() if pa == path for r in v])
        out[path]["buckets"] = {b: summarize(v) for (pa, b), v in sorted(rows.items()) if pa == path}
    return out


STATS = ["mean_kld", "p99_kld", "p999_kld", "max_kld", "mean_abs_dp", "max_abs_dp"]


def against_floor(res, floor):
    """Per statistic of `all`: the candidate's value, the floor's, and whether it is within the floor. Same-top-1 is
    within when its interval reaches the floor's rate."""
    a, f = res["all"], floor["all"]
    out = {s: {"value": a[s], "floor": f[s], "within": a[s] <= f[s]} for s in STATS if s in a and s in f}
    if "same_top1" in a and "same_top1" in f:
        out["same_top1"] = {"value": a["same_top1"], "floor": f["same_top1"], "within": a["same_top1_ci"][1] >= f["same_top1"]}
    return out


def label(ref):
    name = ref.manifest.get("name", "llama.cpp")
    return f"vs {name}" + ("" if ref.manifest.get("high_precision") else " (not a high-precision reference)")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ref")
    ap.add_argument("cand")
    ap.add_argument("--floor")
    ap.add_argument("--out")
    ap.add_argument("--buckets", default="2048,3072,4096")
    a = ap.parse_args()
    ref, cand = open_source(a.ref), open_source(a.cand)
    res = compare(ref, cand, tuple(int(x) for x in a.buckets.split(",")))
    res["reference"] = label(ref)
    res["candidate"] = cand.manifest.get("name", a.cand)
    res["coverage"] = f"positions {ref.n_ctx // 2}-{ref.n_ctx - 2} of {ref.n_ctx}-token chunks; long context is judged by the golden gates, not here"
    if a.floor:
        res["floor"] = against_floor(res, json.load(open(a.floor)))
    s = res["all"]
    print(f"KLD {res['reference']}: {s['n']} positions, mean {s.get('mean_kld', 0):.5f}, p99 {s.get('p99_kld', 0):.4f}, "
          f"max {s.get('max_kld', 0):.4f}, same top-1 {s.get('same_top1', 0):.4f}"
          + ("" if not a.floor else "; " + ", ".join(f"{k} {'within' if v['within'] else 'ABOVE'} floor" for k, v in res["floor"].items())))
    if a.out:
        json.dump(res, open(a.out, "w"), indent=1)
    return 0 if not a.floor or all(v["within"] for v in res["floor"].values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
