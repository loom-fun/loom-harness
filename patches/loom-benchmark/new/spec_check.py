"""Speculative-decoding equivalence gate: a drafting package must produce exactly the target's own output.

Drafting only changes how many tokens one target pass verifies; every committed token is the target's own
choice (greedy, or the same counter-based draw at the same position with a fixed seed). So the gate compares the
package as built (drafting on) with the same package and the same compiled program with drafting off (a copy of
model.json whose execution has draft_depth 0) on identical requests; a package with image input (/v1/models lists
"image") adds image questions (greedy and seeded sampling), since M-RoPE positions flow through verify and drafting.

usage:
  spec_check.py card PKG [--depth D]     -> writes PKG/model_target.json (draft_depth 0, one epoch per turn), or with
                                            --depth D (1-3) PKG/model_depth{D}.json, drafting at that depth
  spec_check.py record URL MODEL OUT [--lean] [--dist N]
                                         -> completions of the fixed request set (greedy + seeded sampling) as JSON lines;
                                            --lean (gates.sh LEVEL=dev): 5 requests (6 with images) of at most 128 tokens (greedy, seeded,
                                            tool call, thinking, one image when the package takes images, and one T=1/top_k 0 request);
                                            --dist N: also N seeds x 8 tokens at T=1/top_p 1/top_k 0 on two prompts,
                                            for the per-position distribution test
  spec_check.py compare TARGET.jsonl DRAFT.jsonl [--metrics URL | --metrics-file FILE] [--pkg PKG --llama URL]
                                         -> exit 1 unless every completion is identical or (with --llama) every
                                            greedy divergence is a near-tie, and every sampled divergence passes the
                                            distribution test; prints acceptance if --metrics, and fails if the
                                            drafting run never proposed a token
gates.sh / port.sh run: record on the drafting server, stop it, serve model_target.json, record, compare.
A difference is either a bug (verification, acceptance or state replay) or a near-tie flipped by rounding: wide
verification (more than 4 tokens per epoch) takes the f16 WMMA GEMM where 1-token decode takes the f32 matvec,
the same mixed-epoch effect consistency.py documents. With --pkg/--llama a greedy divergence passes when llama.cpp
puts both tokens in its top-10 within the near-tie rule (bench_common.near_tie). Everything must still be
deterministic.

A sampled divergence is judged on its own, not through its greedy pair: a drafter whose proposals are coupled to
the sampler (Gumbel or shared-uniform) can be exact in distribution without reproducing each seed's sequence. The
--dist records (many seeds, 8 tokens) give per-position token distributions with drafting on and off; a two-sample
chi-square per position (1-4) and on the joint of tokens 1-2, Bonferroni-corrected, must not reject. Without
--dist records a sampled divergence fails.
"""
import json
import math
import os
import sys
import urllib.request

PROMPTS = [
    "What is the capital of France? Answer in one sentence.",
    "Write a Python function that returns the n-th Fibonacci number, with a docstring.",
    "List the first ten prime numbers separated by commas.",
    "Explain how a hash map works, in about 150 words.",
    "Count from 1 to 60, separated by spaces.",
]
DOC = ("Speculative decoding drafts several tokens cheaply and lets the large model verify them in one pass. "
       "Each verified token is exactly what the large model would have produced on its own. ") * 40
TOOLS = [{"type": "function", "function": {"name": "get_weather", "description": "Current weather for a city.",
          "parameters": {"type": "object", "properties": {"city": {"type": "string"}}, "required": ["city"]}}}]


def post(url, body):
    req = urllib.request.Request(url + "/v1/chat/completions", json.dumps(body).encode(), {"Content-Type": "application/json"})
    return json.load(urllib.request.urlopen(req, timeout=3600))


def image_requests(model):
    """Packages with image input: drafting must not change image answers either (M-RoPE positions in verify/draft)."""
    from vision_golden import builtin_images, data_url
    ims = builtin_images()
    out = []
    for name, samp in (("shapes", {"temperature": 0}), ("wide", {"temperature": 0}),
                       ("shapes", {"temperature": 0.7, "top_p": 0.9, "top_k": 20, "seed": 7})):
        im, q = ims[name]
        out.append({"model": model, "messages": [{"role": "user", "content": [{"type": "image_url", "image_url": {"url": data_url(im)}},
                                                                             {"type": "text", "text": q + " Answer in detail."}]}],
                    "max_tokens": 200, "chat_template_kwargs": {"enable_thinking": False}, **samp})
    return out


def has_images(url):
    try:
        d = json.load(urllib.request.urlopen(url + "/v1/models", timeout=30))
        return any("image" in (m.get("input_modalities") or []) for m in d.get("data", []))
    except Exception:  # noqa: BLE001
        return False


def requests_set(model, images=False):
    out = []
    for i, p in enumerate(PROMPTS):
        for samp in ({"temperature": 0}, {"temperature": 0.7, "top_p": 0.9, "top_k": 20, "seed": 1000 + i}):
            out.append({"model": model, "messages": [{"role": "user", "content": p}], "max_tokens": 256,
                        "chat_template_kwargs": {"enable_thinking": False}, **samp})
    # Also verify full-distribution T=1.0, top_p=1.0, top_k=0 seeded sampling equivalence (e.g. Inkling-2-Mini default).
    out.append({"model": model, "messages": [{"role": "user", "content": PROMPTS[1]}], "max_tokens": 256,
                "chat_template_kwargs": {"enable_thinking": False},
                "temperature": 1.0, "top_p": 1.0, "top_k": 0, "seed": 2001})
    out.append({"model": model, "messages": [{"role": "user", "content": DOC + "\n\nSummarize the text above in three sentences."}],
                "max_tokens": 200, "temperature": 0, "chat_template_kwargs": {"enable_thinking": False}})
    out.append({"model": model, "messages": [{"role": "user", "content": "What's the weather in Paris and in Rome?"}], "tools": TOOLS,
                "max_tokens": 200, "temperature": 0, "chat_template_kwargs": {"enable_thinking": False}})
    out.append({"model": model, "messages": [{"role": "user", "content": "Think step by step: what is 17 * 23?"}],
                "max_tokens": 300, "temperature": 0})
    return out + (image_requests(model) if images else [])


def lean_set(model, images=False):
    """A few requests that still cross every drafting path: greedy, seeded sampling (top_k 20, and the shipping
    T=1/top_p 1/top_k 0), a tool call, a thinking turn and (with image input) one image; 128 tokens each (several
    verify epochs at depth 3)."""
    full = requests_set(model, images)
    k = 3 * images   # the image requests come last
    t1 = next(b for b in full if b.get("temperature") == 1.0 and b.get("top_k") == 0)
    pick = [full[0], full[2], full[3], t1, full[-2 - k], full[-1 - k]] + full[-3:-2] * images
    return [dict(b, max_tokens=min(b["max_tokens"], 128)) for b in pick]


DIST_PROMPTS = [PROMPTS[3], "Write a short story opening about a lighthouse keeper, two sentences."]
DIST_TOKENS = 8


def dist_set(model, n):
    """n seeds x DIST_TOKENS tokens at the shipping sampling (T=1, top_p 1, top_k 0) per prompt: past the first
    token, so verification (and the drafter) decide most of them."""
    return [{"model": model, "messages": [{"role": "user", "content": p}], "max_tokens": DIST_TOKENS,
             "chat_template_kwargs": {"enable_thinking": False}, "temperature": 1.0, "top_p": 1.0, "top_k": 0, "seed": 50_000 + s}
            for p in DIST_PROMPTS for s in range(n)]


def record(url, model, path, lean=False, dist=0):
    with open(path, "w") as f:
        for i, body in enumerate((lean_set if lean else requests_set)(model, has_images(url))):
            r = post(url, body)
            c = r["choices"][0]
            m = c["message"]
            f.write(json.dumps({"i": i, "request": body, "message": m, "finish": c["finish_reason"], "n": r["usage"]["completion_tokens"],
                                "content": m.get("content"), "reasoning": m.get("reasoning_content"),
                                "calls": [(t["function"]["name"], t["function"]["arguments"]) for t in m.get("tool_calls") or []]}) + "\n")
            f.flush()
        for body in dist_set(model, dist):
            m = post(url, body)["choices"][0]["message"]
            f.write(json.dumps({"dist": True, "prompt": body["messages"][0]["content"], "seed": body["seed"],
                                "text": (m.get("reasoning_content") or "") + (m.get("content") or "")}) + "\n")


def card(pkg, depth=0):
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
    lines.append(f"  distribution test: {len(run)} tests, Bonferroni cut {cut:.2g}: {'PASS' if ok else 'FAIL'}"
                 " (a smoke test on output tokens 1-4 only: BLIND to divergences that start later, which is where drafted"
                 " T=1 output diverges (P0.1, 2026-11-24: first divergence at output token ~17 or later); it catches only gross"
                 " shifts there, total variation around 0.2 or more. The evidence is P0.1's near-tie classification of each"
                 " first divergence and the verify-vs-decode KLD)")
    return ok, lines


def near_tie_divergence(x, y, pkg, llama):
    """(ok, message) for a greedy divergence: llama.cpp's log-probs at the first differing token."""
    from bench_common import GREEDY, Package, llama_completion, llama_greedy, near_tie, near_tie_at, top_logprobs
    P = Package(pkg)
    req = x["request"]
    think = (req.get("chat_template_kwargs") or {}).get("enable_thinking")
    msgs = req["messages"]
    is_img = any(isinstance(m.get("content"), list) for m in msgs or [])
    if is_img:
        import vision_golden as VG
        parts = msgs[0]["content"]
        durl = next(p["image_url"]["url"] for p in parts if p.get("type") == "image_url")
        question = next(p["text"] for p in parts if p.get("type") == "text")
        prompt = VG._vision_prompt(P, question)
        bos = (P.chat or {}).get("bos", "")
        if bos and prompt.startswith(bos) and VG.adds_bos(P.cfg["gguf"]):
            prompt = prompt[len(bos):]
        t1 = P.ids(P.raw_from_chat(x["message"], x["finish"] == "stop", think, prompt))
        t2 = P.ids(P.raw_from_chat(y["message"], y["finish"] == "stop", think, prompt))
        k = next((j for j, (u, v) in enumerate(zip(t1, t2)) if u != v), min(len(t1), len(t2)))
        if k >= min(len(t1), len(t2)):
            return False, f"one completion is a prefix of the other at token {k} (not a near-tie)"
        body = dict(GREEDY, prompt={"prompt_string": prompt + P.tok.decode(list(t1[:k]), skip_special_tokens=False),
                                    "multimodal_data": [durl.split(",", 1)[1]]},
                    n_predict=1, n_probs=10, return_tokens=True)
        r = llama_completion(llama, body, P)
        if r.get("_pending") or not r.get("completion_probabilities"):
            return False, f"pending/missing llama.cpp image log-probs at token {k}"
        top = top_logprobs(r["completion_probabilities"], 0)
        ok = near_tie(top, t1[k], t2[k])
        gap = abs(top[t1[k]] - top[t2[k]]) if t1[k] in top and t2[k] in top else None
        return ok, f"first divergence at token {k}: {P.tok.decode(t1[k:k + 1])!r} vs {P.tok.decode(t2[k:k + 1])!r}, llama.cpp image gap {gap}"
    prompt = P.render_messages(msgs, req.get("tools"), enable_thinking=think)
    t1 = P.ids(P.raw_from_chat(x["message"], x["finish"] == "stop", think, prompt))
    t2 = P.ids(P.raw_from_chat(y["message"], y["finish"] == "stop", think, prompt))
    k = next((j for j, (u, v) in enumerate(zip(t1, t2)) if u != v), min(len(t1), len(t2)))
    if k >= min(len(t1), len(t2)):
        return False, f"one completion is a prefix of the other at token {k} (not a near-tie)"
    g = llama_greedy(llama, P.ids(prompt) + t1[:k], 1, P, n_probs=10)[0]
    top = {t["id"]: t["logprob"] for t in g["completion_probabilities"][0]["top_logprobs"]}
    ok = near_tie_at(llama, P.ids(prompt) + t1[:k], top, t1[k], t2[k], P)
    gap = abs(top[t1[k]] - top[t2[k]]) if t1[k] in top and t2[k] in top else None
    return ok, f"first divergence at token {k}: {P.tok.decode(t1[k:k + 1])!r} vs {P.tok.decode(t2[k:k + 1])!r}, llama.cpp gap {gap}"


def compare(a_path, b_path, metrics=None, pkg=None, llama=None):
    rows_a = [json.loads(l) for l in open(a_path)]
    rows_b = [json.loads(l) for l in open(b_path)]
    a = [r for r in rows_a if not r.get("dist")]
    b = [r for r in rows_b if not r.get("dist")]
    da = [r for r in rows_a if r.get("dist")]
    db = [r for r in rows_b if r.get("dist")]
    dist_ok = None
    if da and db:
        dist_ok, lines = dist_test(da, db, pkg)
        print("\n".join(lines))
    bad = ties = 0
    greedy_ok = {}
    # Seed-for-seed divergence of sampled completions, reported as a metric (not a verdict): a jump shows up here.
    P = None
    if pkg:
        from bench_common import Package
        P = Package(pkg)
    sampled = sampled_same = 0
    first_div = []
    for x, y in zip(a, b):
        if (x.get("request") or {}).get("temperature"):
            sampled += 1
            t1 = tokens_of((x["reasoning"] or "") + (x["content"] or ""), P)
            t2 = tokens_of((y["reasoning"] or "") + (y["content"] or ""), P)
            if t1 == t2 and x["calls"] == y["calls"]:
                sampled_same += 1
            else:
                first_div.append(next((j for j, (u, v) in enumerate(zip(t1, t2)) if u != v), min(len(t1), len(t2))))
    for x, y in zip(a, b):
        same = all(x[k] == y[k] for k in ("content", "reasoning", "calls", "n"))
        req = x.get("request") or {}
        key = json.dumps(req.get("messages"))
        greedy = not req.get("temperature")
        if same:
            greedy_ok.setdefault(key, True)
            continue
        s1, s2 = (x["reasoning"] or "") + (x["content"] or ""), (y["reasoning"] or "") + (y["content"] or "")
        k = next((j for j, (c1, c2) in enumerate(zip(s1, s2)) if c1 != c2), min(len(s1), len(s2)))
        print(f"DIFF request {x['i']} at char {k}: target {s1[max(0, k - 40):k + 40]!r} | draft {s2[max(0, k - 40):k + 40]!r}")
        ok = False
        if pkg and llama and greedy and "message" in x:
            ok, why = near_tie_divergence(x, y, pkg, llama)
            print(f"   {'near-tie' if ok else 'NOT a near-tie'}: {why}")
            greedy_ok[key] = ok
        elif not greedy:
            # Judged on its own: one seed's sequence may differ under distribution-exact drafting; the distribution
            # test decides, and without it the divergence fails.
            ok = bool(dist_ok)
            why = "the per-position distribution test passes, but it sees output tokens 1-4 only" if ok else ("the distribution test rejects" if dist_ok is False else "no distribution records: record with --dist")
            print(f"   sampled: {'accepted' if ok else 'not accepted'} ({why})")
        ties += ok
        bad += not ok
    if len(a) != len(b):
        bad += 1
        print(f"DIFF: {len(a)} vs {len(b)} records")
    acc = ""
    if metrics:
        from draft_telemetry import draft_counters, per_pass_between, proposals_unreported
        text = (urllib.request.urlopen(metrics + "/metrics", timeout=30).read().decode() if metrics.startswith("http")
                else open(metrics).read())
        vals = draft_counters(text)
        # The drafting run must actually draft, or the gate compares the target with itself. The proposal count is the
        # server's reported value only: hrx-loom 0.3.0 reports none for a service ABI 1 controller (null), and it is
        # never reconstructed from the configured depth. Then accepted drafted tokens are what shows drafting ran.
        if vals.get("draft_proposed_tokens"):
            acc = f", acceptance {vals['draft_accepted_inputs'] / vals['draft_proposed_tokens']:.0%} of {int(vals['draft_proposed_tokens'])} proposals"
        elif proposals_unreported(vals) and vals["draft_accepted_inputs"] > 0:
            pp = per_pass_between({}, vals)
            passes = int(vals.get("decode_tokens", 0) - vals["draft_accepted_inputs"])
            acc = (f", acceptance not reported ({int(vals['draft_accepted_inputs'])} drafted tokens accepted"
                   + (f" in {passes} verification passes, {pp:.3f} per pass" if pp is not None else "") + "; the server counts no proposals)")
        else:
            bad += 1
            if proposals_unreported(vals):
                print("DRAFTING NOT SHOWN: the server reports no proposal count (proposed_tokens null: a service ABI 1 controller on hrx-loom 0.3) and accepted no drafted token, so nothing shows drafting ran")
            else:
                print("DRAFTING NEVER RAN: the drafting server proposed no tokens (draft_proposed_tokens is 0 or missing)")
    if dist_ok is False:
        bad += 1
    print(f"SPEC_CHECK {'PASS' if not bad else 'FAIL'}: {len(a) - bad - ties}/{len(a)} completions identical, {ties} near-tie{acc}"
          + ("" if dist_ok is None else f", distribution test {'PASS' if dist_ok else 'FAIL'} (tokens 1-4 only)")
          + ("" if not sampled else f"; sampled seed-for-seed {sampled_same}/{sampled} identical"
             + (f", first divergence at {'token' if P else 'word'} {sorted(first_div)}" if first_div else "")))
    return 0 if not bad else 1


if __name__ == "__main__":
    cmd = sys.argv[1]
    opt0 = lambda f, d=None: sys.argv[sys.argv.index(f) + 1] if f in sys.argv else d
    if cmd == "card":
        card(sys.argv[2], int(opt0("--depth", 0)))
    elif cmd == "record":
        record(sys.argv[2], sys.argv[3], sys.argv[4], "--lean" in sys.argv[5:], int(opt0("--dist", 0)))
    elif cmd == "compare":
        flag = "--metrics" if "--metrics" in sys.argv else ("--metrics-file" if "--metrics-file" in sys.argv else None)
        m = sys.argv[sys.argv.index(flag) + 1] if flag else None
        opt = lambda f: sys.argv[sys.argv.index(f) + 1] if f in sys.argv else None
        sys.exit(compare(sys.argv[2], sys.argv[3], m, opt("--pkg"), opt("--llama")))
