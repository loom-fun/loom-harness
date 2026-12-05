"""Known-answer cases for scripts/loom/kld.py, on small files written in llama-perplexity's exact base format (the encoder
below follows llama.cpp tools/perplexity/perplexity.cpp log_softmax) and in the Loom f32 dump format. Seeded.

usage: python3 kld_cases.py
"""
import json
import math
import os
import subprocess
import sys
import tempfile

import numpy as np

HERE = os.path.dirname(__file__)
sys.path.insert(0, os.path.join(HERE, "..", "..", "scripts", "loom"))
import kld as K  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if not ok else ""))


def encode_row(logits, n_vocab):
    """llama.cpp's log_softmax into uint16 (scale, min log-prob, then nearest_int((logit - min_logit) / scale))."""
    mx, mn = float(logits.max()), float(logits.min())
    mn = max(mn, mx - 16)
    lse = math.log(float(np.exp(logits.astype(np.float64) - mx).sum()))
    min_lp = np.float32(mn - mx - lse)
    scale = np.float32((mx - mn) / 65535.0)
    nv = 2 * ((n_vocab + 1) // 2) + 4
    row = np.zeros(nv, "<u2")
    row[:4] = np.frombuffer(np.array([scale, min_lp], "<f4").tobytes(), "<u2")
    q = np.where(logits > mn, np.rint((logits - mn) / scale), 0)
    row[4:4 + n_vocab] = q.astype("<u2")
    return row


def write_base(path, logits, tokens, n_ctx, n_vocab, manifest=None):
    n_chunk = tokens.shape[0]
    with open(path, "wb") as f:
        f.write(b"_logits_")
        f.write(np.array([n_ctx], "<u4").tobytes())
        f.write(np.array([n_vocab, n_chunk], "<i4").tobytes())
        f.write(tokens.astype("<i4").tobytes())
        first = n_ctx // 2
        for c in range(n_chunk):
            for p in range(first, n_ctx - 1):
                f.write(encode_row(logits[c, p], n_vocab).tobytes())
    if manifest:
        json.dump(manifest, open(path + ".manifest.json", "w"))


def write_dump(d, logits, tokens, n_ctx, n_vocab, rows):
    os.makedirs(d, exist_ok=True)
    np.stack([logits[c, p] for c, p, _ in rows]).astype("<f4").tofile(os.path.join(d, "rows.f32"))
    json.dump({"n_ctx": n_ctx, "n_vocab": n_vocab, "tokens": tokens.reshape(-1).tolist(), "rows": [list(r) for r in rows]}, open(os.path.join(d, "rows.json"), "w"))


rng = np.random.default_rng(0)
n_ctx, n_vocab, n_chunk = 16, 37, 3   # odd vocabulary: the row is padded to an even length
tokens = rng.integers(0, n_vocab, (n_chunk, n_ctx))
logits = rng.normal(0, 3, (n_chunk, n_ctx, n_vocab)).astype(np.float32)
tmp = tempfile.mkdtemp()
base = os.path.join(tmp, "ref.bin")
write_base(base, logits, tokens, n_ctx, n_vocab, {"name": "llama.cpp ROCm b12669 (R1)"})

# The reader decodes the writer's rows back to the true log-probs within the format's resolution.
src = K.open_source(base)
check("header: n_ctx, n_vocab, n_chunk, tokens", (src.n_ctx, src.n_vocab, src.n_chunk) == (n_ctx, n_vocab, n_chunk) and np.array_equal(src.tokens, tokens))
lp_true = logits[1, 10].astype(np.float64) - np.log(np.exp(logits[1, 10].astype(np.float64)).sum())
err = np.abs(src.logprobs(1, 10) - lp_true)[lp_true > lp_true.max() - 16].max()
check("decoded log-probs within the uint16 resolution", err <= src.resolution(1, 10) * 0.51 + 1e-6, (err, src.resolution(1, 10)))
check("rows cover positions n_ctx/2 .. n_ctx-2", [k[1] for k in src.keys()[:7]] == list(range(8, 15)))

# The same logits as a Loom dump: KLD ~ 0 (only the reference's rounding), top-1 always the same.
rows = [(c, p, "prefill") for c in range(n_chunk) for p in range(8, 15)]
same = os.path.join(tmp, "same")
write_dump(same, logits, tokens, n_ctx, n_vocab, rows)
res = K.compare(src, K.open_source(same))
check("identical logits: KLD at the storage floor", res["all"]["max_kld"] < 1e-3 and res["all"]["same_top1"] == 1.0, res["all"])
check("identical logits: every reference row matched", res["all"]["n"] == len(rows) and res["rows_not_in_reference"] == 0)

# A perturbed candidate: known KLD computed directly, top-1 agreement drops, dp nonzero.
noisy = logits + rng.normal(0, 0.5, logits.shape).astype(np.float32)
pert = os.path.join(tmp, "pert")
write_dump(pert, noisy, tokens, n_ctx, n_vocab, [(c, p, "prefill" if p < 12 else "decode") for c in range(n_chunk) for p in range(8, 15)])
res = K.compare(src, K.open_source(pert))
direct = []
for c in range(n_chunk):
    for p in range(8, 15):
        a = logits[c, p].astype(np.float64)
        b = noisy[c, p].astype(np.float64)
        la, lb = a - np.log(np.exp(a).sum()), b - np.log(np.exp(b).sum())
        k = la > -16
        direct.append(float((np.exp(la[k]) * (la[k] - lb[k])).sum()))
check("mean KLD matches a direct computation", abs(res["all"]["mean_kld"] - np.mean(direct)) < 2e-3, (res["all"]["mean_kld"], np.mean(direct)))
check("max KLD matches a direct computation", abs(res["all"]["max_kld"] - max(direct)) < 2e-3)
check("paths reported apart", res["prefill"]["n"] == 12 and res["decode"]["n"] == 9, (res["prefill"]["n"], res["decode"]["n"]))
check("same-top-1 has a Wilson interval around it", res["all"]["same_top1_ci"][0] <= res["all"]["same_top1"] <= res["all"]["same_top1_ci"][1])

# Floor: the identical run is within a floor taken from the perturbed one; the perturbed one is above the identical's.
f_ok = K.against_floor(K.compare(src, K.open_source(same)), res)
f_bad = K.against_floor(res, K.compare(src, K.open_source(same)))
check("within the floor", all(v["within"] for v in f_ok.values()), f_ok)
check("above the floor", not f_bad["mean_kld"]["within"] and not f_bad["max_kld"]["within"], f_bad)

# A candidate on other tokens is not compared; a candidate row the reference lacks is counted.
other = os.path.join(tmp, "other")
t2 = tokens.copy()
t2[0, 3] = (t2[0, 3] + 1) % n_vocab
write_dump(other, logits, t2, n_ctx, n_vocab, rows + [(0, 2, "prefill")])
res2 = K.compare(src, K.open_source(other))
check("chunk with other tokens skipped, row outside the reference counted", res2["chunks_with_other_tokens"] == 7 and res2["rows_not_in_reference"] == 1, res2)

# The label names the reference and says when it is not high precision; a high-precision one is not qualified.
check("label: not a high-precision reference", K.label(src) == "vs llama.cpp ROCm b12669 (R1) (not a high-precision reference)")
json.dump({"name": "R0 CPU F32", "high_precision": True}, open(base + ".manifest.json", "w"))
check("label: a high-precision reference slots in without code changes", K.label(K.open_source(base)) == "vs R0 CPU F32")

# The command line: exit 0 within the floor, 1 above it.
fl = os.path.join(tmp, "floor.json")
json.dump(K.compare(src, K.open_source(same)), open(fl, "w"))
cli = [sys.executable, "-B", os.path.join(HERE, "..", "..", "scripts", "loom", "kld.py"), base]
r = subprocess.run(cli + [same, "--floor", fl], capture_output=True, text=True)
check("cli: within the floor exits 0", r.returncode == 0 and "within floor" in r.stdout, r.stdout + r.stderr)
r = subprocess.run(cli + [pert, "--floor", fl, "--out", os.path.join(tmp, "o.json")], capture_output=True, text=True)
check("cli: above the floor exits 1 and writes its report", r.returncode == 1 and "ABOVE floor" in r.stdout and os.path.isfile(os.path.join(tmp, "o.json")), r.stdout + r.stderr)

sys.exit(1 if fails else 0)
