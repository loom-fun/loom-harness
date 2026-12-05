"""Patch the loom-benchmark skill's spec_check.py (P0.2 of the quality spec, 2026-11-24): sampled outputs are judged on
their own by a per-position distribution test, the lean set includes the shipping T=1/top_k 0 sampling, card writes
per-depth deployment files, and a drafting run that never drafted fails. Idempotent only on an unpatched file.

usage: python3 apply_spec_check.py FILE
"""
import sys

p = sys.argv[1]
s = open(p).read()


def rep(a, b):
    global s
    assert s.count(a) == 1, f"anchor not found once: {a[:70]!r}"
    s = s.replace(a, b)


rep('''  spec_check.py card PKG                 -> writes PKG/model_target.json (draft_depth 0, one epoch per turn)
  spec_check.py record URL MODEL OUT [--lean]''', '''  spec_check.py card PKG [--depth D]     -> writes PKG/model_target.json (draft_depth 0, one epoch per turn), or with
                                            --depth D (1-3) PKG/model_depth{D}.json, drafting at that depth
  spec_check.py record URL MODEL OUT [--lean] [--dist N]''')
rep('''                                            tool call, thinking, one image when the package takes images)''', '''                                            tool call, thinking, one image when the package takes images, and one T=1/top_k 0 request);
                                            --dist N: also N seeds x 8 tokens at T=1/top_p 1/top_k 0 on two prompts,
                                            for the per-position distribution test''')
rep('''                                         -> exit 1 unless every completion is identical or (with --llama) every
                                            greedy divergence is a near-tie; prints acceptance if --metrics''', '''                                         -> exit 1 unless every completion is identical or (with --llama) every
                                            greedy divergence is a near-tie, and every sampled divergence passes the
                                            distribution test; prints acceptance if --metrics, and fails if the
                                            drafting run never proposed a token''')
rep('''puts both tokens in its top-10 within the near-tie rule (bench_common.near_tie); a sampled divergence passes when
the same prompt's greedy pair is identical or a near-tie. Everything must still be deterministic.''', '''puts both tokens in its top-10 within the near-tie rule (bench_common.near_tie). Everything must still be
deterministic.

A sampled divergence is judged on its own, not through its greedy pair: a drafter whose proposals are coupled to
the sampler (Gumbel or shared-uniform) can be exact in distribution without reproducing each seed's sequence. The
--dist records (many seeds, 8 tokens) give per-position token distributions with drafting on and off; a two-sample
chi-square per position (1-4) and on the joint of tokens 1-2, Bonferroni-corrected, must not reject. Without
--dist records a sampled divergence fails.''')
rep('''def lean_set(model, images=False):
    """A few requests that still cross every drafting path: greedy, seeded sampling, a tool call, a thinking turn
    and (with image input) one image; 128 tokens each (several verify epochs at depth 3)."""
    full = requests_set(model, images)
    k = 3 * images   # the image requests come last
    pick = [full[0], full[2], full[3], full[-2 - k], full[-1 - k]] + full[-3:-2] * images''', '''def lean_set(model, images=False):
    """A few requests that still cross every drafting path: greedy, seeded sampling (top_k 20, and the shipping
    T=1/top_p 1/top_k 0), a tool call, a thinking turn and (with image input) one image; 128 tokens each (several
    verify epochs at depth 3)."""
    full = requests_set(model, images)
    k = 3 * images   # the image requests come last
    t1 = next(b for b in full if b.get("temperature") == 1.0 and b.get("top_k") == 0)
    pick = [full[0], full[2], full[3], t1, full[-2 - k], full[-1 - k]] + full[-3:-2] * images''')
rep('''def record(url, model, path, lean=False):
    with open(path, "w") as f:''', '''DIST_PROMPTS = [PROMPTS[3], "Write a short story opening about a lighthouse keeper, two sentences."]
DIST_TOKENS = 8


def dist_set(model, n):
    """n seeds x DIST_TOKENS tokens at the shipping sampling (T=1, top_p 1, top_k 0) per prompt: past the first
    token, so verification (and the drafter) decide most of them."""
    return [{"model": model, "messages": [{"role": "user", "content": p}], "max_tokens": DIST_TOKENS,
             "chat_template_kwargs": {"enable_thinking": False}, "temperature": 1.0, "top_p": 1.0, "top_k": 0, "seed": 50_000 + s}
            for p in DIST_PROMPTS for s in range(n)]


def record(url, model, path, lean=False, dist=0):
    with open(path, "w") as f:''')
rep('''                                "calls": [(t["function"]["name"], t["function"]["arguments"]) for t in m.get("tool_calls") or []]}) + "\\n")
            f.flush()''', '''                                "calls": [(t["function"]["name"], t["function"]["arguments"]) for t in m.get("tool_calls") or []]}) + "\\n")
            f.flush()
        for body in dist_set(model, dist):
            m = post(url, body)["choices"][0]["message"]
            f.write(json.dumps({"dist": True, "prompt": body["messages"][0]["content"], "seed": body["seed"],
                                "text": (m.get("reasoning_content") or "") + (m.get("content") or "")}) + "\\n")''')
rep('''def card(pkg):
    m = json.load(open(f"{pkg}/model.json"))
    for p in m["presets"].values():
        ex = p.get("execution", {})
        ex["draft_depth"] = 0
        ex.pop("continuation_epochs", None)
    json.dump(m, open(f"{pkg}/model_target.json", "w"), indent=1)
    print(f"{pkg}/model_target.json")''', '''def card(pkg, depth=0):
    m = json.load(open(f"{pkg}/model.json"))
    for p in m["presets"].values():
        ex = p.setdefault("execution", {})
        ex["draft_depth"] = depth
        if depth == 0:
            ex.pop("continuation_epochs", None)
    out = f"{pkg}/model_target.json" if depth == 0 else f"{pkg}/model_depth{depth}.json"
    json.dump(m, open(out, "w"), indent=1)
    print(out)


def chi2_sf(x, k):
    """P(X > x) for a chi-square with k degrees of freedom (regularized upper incomplete gamma; no scipy)."""
    if x <= 0 or k <= 0:
        return 1.0
    a, z = k / 2.0, x / 2.0
    if z < a + 1:   # series for the lower part
        term = total = 1.0 / a
        n = 0
        while abs(term) > 1e-15 * abs(total) and n < 10_000:
            n += 1
            term *= z / (a + n)
            total += term
        return max(0.0, 1.0 - total * math.exp(-z + a * math.log(z) - math.lgamma(a)))
    tiny = 1e-300   # continued fraction for the upper part (Lentz)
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


def two_sample(xs, ys, min_expected=5):
    """Two-sample chi-square on categorical draws: (statistic, dof, p, total variation). Categories with an expected
    count under min_expected in either sample are pooled into one."""
    from collections import Counter
    cx, cy = Counter(xs), Counter(ys)
    nx, ny = len(xs), len(ys)
    if not nx or not ny:
        return 0.0, 0, 1.0, 0.0
    tv = 0.5 * sum(abs(cx[c] / nx - cy[c] / ny) for c in set(cx) | set(cy))
    cats, other = [], (0, 0)
    for c in set(cx) | set(cy):
        tot = cx[c] + cy[c]
        if min(tot * nx / (nx + ny), tot * ny / (nx + ny)) < min_expected:
            other = (other[0] + cx[c], other[1] + cy[c])
        else:
            cats.append((cx[c], cy[c]))
    if sum(other):
        cats.append(other)
    if len(cats) < 2:
        return 0.0, 0, 1.0, tv
    stat = 0.0
    for a_, b_ in cats:
        tot = a_ + b_
        ea, eb = tot * nx / (nx + ny), tot * ny / (nx + ny)
        stat += (a_ - ea) ** 2 / ea + (b_ - eb) ** 2 / eb
    dof = len(cats) - 1
    return stat, dof, chi2_sf(stat, dof), tv


def tokens_of(text, pkg_obj):
    """Token ids of a sampled completion (the package's tokenizer), or whitespace pieces without a package: the same
    mapping on both sides, so the distributions compare like for like."""
    return list(pkg_obj.ids(text)) if pkg_obj is not None else text.split()


def dist_test(a, b, pkg=None, alpha=0.001, positions=4):
    """Per prompt: positions 1..positions and the joint of tokens 1-2, drafting off (a) against on (b). Returns
    (ok, lines). Bonferroni over every test that ran."""
    P = None
    if pkg:
        from bench_common import Package
        P = Package(pkg)
    lines, tests = [], []
    for prompt in sorted({r["prompt"] for r in a}):
        ra = sorted((r for r in a if r["prompt"] == prompt), key=lambda r: r["seed"])
        rb = sorted((r for r in b if r["prompt"] == prompt), key=lambda r: r["seed"])
        ta = [tokens_of(r["text"], P) for r in ra]
        tb = [tokens_of(r["text"], P) for r in rb]
        same = sum(1 for r1, r2 in zip(ra, rb) if r1["seed"] == r2["seed"] and r1["text"] == r2["text"])
        lines.append(f"  dist {prompt[:40]!r}: {len(ta)} vs {len(tb)} seeds, {same} identical sequences")
        for j in range(positions):
            tests.append((f"position {j + 1}", prompt, *two_sample([tuple(t[j:j + 1]) for t in ta if len(t) > j], [tuple(t[j:j + 1]) for t in tb if len(t) > j])))
        tests.append(("tokens 1-2 joint", prompt, *two_sample([tuple(t[:2]) for t in ta], [tuple(t[:2]) for t in tb])))
    run = [t for t in tests if t[3] > 0]
    cut = alpha / max(1, len(run))
    ok = True
    for name, prompt, stat, dof, p, tv in tests:
        bad = dof > 0 and p < cut
        ok &= not bad
        lines.append(f"  {'REJECT' if bad else 'ok    '} {prompt[:30]!r} {name}: chi2 {stat:.1f} (dof {dof}), p {p:.3g}, TV {tv:.3f}")
    lines.append(f"  distribution test: {len(run)} tests, Bonferroni cut {cut:.2g}: {'PASS' if ok else 'FAIL'}")
    return ok, lines''')
rep('''def compare(a_path, b_path, metrics=None, pkg=None, llama=None):
    a = [json.loads(l) for l in open(a_path)]
    b = [json.loads(l) for l in open(b_path)]
    bad = ties = 0
    greedy_ok = {}''', '''def compare(a_path, b_path, metrics=None, pkg=None, llama=None):
    rows_a = [json.loads(l) for l in open(a_path)]
    rows_b = [json.loads(l) for l in open(b_path)]
    a = [r for r in rows_a if not r.get("dist")]
    b = [r for r in rows_b if not r.get("dist")]
    da = [r for r in rows_a if r.get("dist")]
    db = [r for r in rows_b if r.get("dist")]
    dist_ok = None
    if da and db:
        dist_ok, lines = dist_test(da, db, pkg)
        print("\\n".join(lines))
    bad = ties = 0
    greedy_ok = {}''')
rep('''        elif pkg and llama and not greedy:
            ok = greedy_ok.get(key, False)
            print(f"   sampled: {'accepted (its greedy pair is identical or a near-tie)' if ok else 'not accepted'}")''', '''        elif not greedy:
            # Judged on its own: one seed's sequence may differ under distribution-exact drafting; the distribution
            # test decides, and without it the divergence fails.
            ok = bool(dist_ok)
            why = "the per-position distribution test passes" if ok else ("the distribution test rejects" if dist_ok is False else "no distribution records: record with --dist")
            print(f"   sampled: {'accepted' if ok else 'not accepted'} ({why})")''')
rep('''        if vals.get("draft_proposed_tokens"):
            acc = f", acceptance {vals['draft_accepted_inputs'] / vals['draft_proposed_tokens']:.0%} of {int(vals['draft_proposed_tokens'])} proposals"''', '''        if vals.get("draft_proposed_tokens"):
            acc = f", acceptance {vals['draft_accepted_inputs'] / vals['draft_proposed_tokens']:.0%} of {int(vals['draft_proposed_tokens'])} proposals"
        else:
            # The drafting run must actually draft, or the gate compares the target with itself.
            bad += 1
            print("DRAFTING NEVER RAN: the drafting server proposed no tokens (draft_proposed_tokens is 0 or missing)")''')
rep('''    print(f"SPEC_CHECK {'PASS' if not bad else 'FAIL'}: {len(a) - bad - ties}/{len(a)} completions identical, {ties} near-tie{acc}")''', '''    if dist_ok is False:
        bad += 1
    print(f"SPEC_CHECK {'PASS' if not bad else 'FAIL'}: {len(a) - bad - ties}/{len(a)} completions identical, {ties} near-tie{acc}"
          + ("" if dist_ok is None else f", distribution test {'PASS' if dist_ok else 'FAIL'}"))''')
rep('''    if cmd == "card":
        card(sys.argv[2])
    elif cmd == "record":
        record(sys.argv[2], sys.argv[3], sys.argv[4], "--lean" in sys.argv[5:])''', '''    opt0 = lambda f, d=None: sys.argv[sys.argv.index(f) + 1] if f in sys.argv else d
    if cmd == "card":
        card(sys.argv[2], int(opt0("--depth", 0)))
    elif cmd == "record":
        record(sys.argv[2], sys.argv[3], sys.argv[4], "--lean" in sys.argv[5:], int(opt0("--dist", 0)))''')
rep("import json\nimport os\nimport sys\nimport urllib.request", "import json\nimport math\nimport os\nimport sys\nimport urllib.request")
open(p, "w").write(s)
print("patched", p)
