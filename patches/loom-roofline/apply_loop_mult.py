"""Patch the loom-roofline skill's roofline.py (P0.4 of the quality spec, 2026-11-24): count per-token weight passes for
looped architectures. inkling2_loop runs blocks [loop.start, loop.end) loop.count times per token (6 + 12x3 + 6 = 48
logical layers from 24 physical blocks), so those blocks' weights, KV reads and attention flops count loop.count times.
The unpatched script counted each physical block once (decode ceiling 98.5 instead of ~56 tok/s on Inkling-2-Mini).
Idempotent only on an unpatched file.

usage: python3 apply_loop_mult.py FILE
"""
import sys

p = sys.argv[1]
s = open(p).read()


def rep(a, b):
    global s
    assert s.count(a) == 1, f"anchor not found once: {a[:70]!r}"
    s = s.replace(a, b)


rep('''    ratios = g("attention.compress_ratios") or []
    return dict(arch=arch, L=L,''', '''    ratios = g("attention.compress_ratios") or []
    # Looped blocks (inkling2_loop): blocks [loop.start, loop.end) run loop.count times per token, so their weights are
    # streamed, their KV read and their attention computed once per application. mult: physical block -> applications.
    lc, ls, le = int(g("loop.count", 1) or 1), int(g("loop.start", 0) or 0), int(g("loop.end", 0) or 0)
    mult = {i: lc for i in range(ls, le)} if lc > 1 and le > ls else {}
    return dict(arch=arch, L=L, mult=mult,''')
rep('''    tied = "output.weight" not in tensors
    read, params, head_bytes, detail = 0.0, 0.0, 0, {}
    for name, (nb, shape) in tensors.items():
        numel = math.prod(shape)''', '''    tied = "output.weight" not in tensors
    read, params, head_bytes, detail = 0.0, 0.0, 0, {}
    for name, (nb, shape) in tensors.items():
        blk = re.match(r"blk\\.(\\d+)\\.", name)
        rep = geo.get("mult", {}).get(int(blk.group(1)), 1) if blk else 1   # weight passes per token (looped blocks)
        nb, numel = nb * rep, math.prod(shape) * rep''')
rep('''    tot = 0
    for i in sorted(geo["attn"]):
        sl = i in geo["sliding"]
        hd = geo["hd_swa"] if sl else geo["hd"]
        n = min(ctx, geo["window"]) if (sl and geo["window"]) else ctx
        if sparse_ratio(geo, i):
            tot += (ctx // geo["ratios"][i]) * geo["idx_dim"] * 2
            n = min(n, geo["top_k"])
        tot += 2 * geo["kvh_l"][i] * hd * 2 * n
    return tot''', '''    tot = 0
    for i in sorted(geo["attn"]):
        sl = i in geo["sliding"]
        hd = geo["hd_swa"] if sl else geo["hd"]
        n = min(ctx, geo["window"]) if (sl and geo["window"]) else ctx
        r = geo.get("mult", {}).get(i, 1)   # each application of a looped block attends its own K/V
        if sparse_ratio(geo, i):
            tot += r * (ctx // geo["ratios"][i]) * geo["idx_dim"] * 2
            n = min(n, geo["top_k"])
        tot += r * 2 * geo["kvh_l"][i] * hd * 2 * n
    return tot''')
rep('''        if sparse_ratio(geo, i):   # the indexer scores every compressed key, attention covers the top_k only
            tot += 2 * geo["idx_heads"] * geo["idx_dim"] * (P / 2) / geo["ratios"][i]
            avg = min(avg, geo["top_k"])
        tot += 2 * 2 * geo["heads"] * hd * avg''', '''        r = geo.get("mult", {}).get(i, 1)   # looped blocks attend once per application
        if sparse_ratio(geo, i):   # the indexer scores every compressed key, attention covers the top_k only
            tot += r * 2 * geo["idx_heads"] * geo["idx_dim"] * (P / 2) / geo["ratios"][i]
            avg = min(avg, geo["top_k"])
        tot += r * 2 * 2 * geo["heads"] * hd * avg''')
open(p, "w").write(s)
print("patched", p)
