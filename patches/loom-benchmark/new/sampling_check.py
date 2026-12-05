"""Sampling gate: temperature / top_p / top_k / seed behave as specified.

Checks, on one short prompt with thinking off when the template allows it:
  1. temperature 0 == a request without sampling fields (greedy), and top_k 1 == greedy;
  2. the same seed reproduces the same completion; different seeds vary;
  3. the empirical first-token distribution at temperature 1 (N draws, distinct seeds) matches
     llama.cpp's probabilities for the same prompt ids (total-variation distance), when --llama is given;
  4. so does the second token's, given the most common first token: each draw samples 8 tokens, so the second is
     decided by verification (with drafting on), where a broken verifier or residual sampler would show.

usage: sampling_check.py PKG LOOM_URL [--llama URL] [--draws 200]
  --draws 0: checks 1-2 only (gates.sh LEVEL=dev); --llama then only decides whether check 2's
  "different seeds vary" applies (one cached 1-token reference)
"""
import argparse
import collections
import json
import math
import os
import sys

import requests

from bench_common import Package, llama_greedy

PROMPT = "Pick a random fruit: apple, banana, cherry or grape. Answer with just the fruit name in lowercase."


def visible_reference(url, ids, P, max_prefix=4):
    """llama.cpp's distribution for the first token Loom shows in text: loom-serve strips structural channel tokens
    (the chat's nonspecial_tokens, e.g. Inkling's <|message_model|>), so skip llama.cpp's greedy structural prefix and
    ask at the position after it. Returns (prefix ids, llama response at that position)."""
    structural = set(P.chat.get("nonspecial_tokens") or [])
    if not structural:
        return [], llama_greedy(url, ids, 1, P, n_probs=20)[0]
    r, gen, _ = llama_greedy(url, ids, max_prefix + 1, P, n_probs=20)
    prefix = []
    for tid in gen[:max_prefix]:
        if P.tok.id_to_token(tid) not in structural:
            break
        prefix.append(tid)
    if len(gen) <= len(prefix):
        raise SystemExit("llama.cpp produced no visible token after its structural prefix")
    g = r if not prefix else llama_greedy(url, ids + prefix, 1, P, n_probs=20)[0]
    return prefix, g


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg")
    ap.add_argument("url")
    ap.add_argument("--llama", default=None)
    ap.add_argument("--draws", type=int, default=200)
    a = ap.parse_args()
    P = Package(a.pkg)
    thinking = False if P.chat.get("thinking") == "toggle" else None
    extra = {"chat_template_kwargs": {"enable_thinking": False}} if thinking is False else {}
    msgs = [{"role": "user", "content": PROMPT}]

    def choice(max_tokens=16, **kw):
        r = requests.post(a.url + "/v1/chat/completions", timeout=600,
                          json={"model": P.model_id, "messages": msgs, "max_tokens": max_tokens, **extra, **kw}).json()
        if "error" in r:
            raise SystemExit(f"Loom error: {r['error']}")
        return r["choices"][0]

    def text_of(c):
        m = c["message"]
        return (m.get("reasoning_content") or "") + (m.get("content") or "")

    def ask(max_tokens=16, **kw):
        return text_of(choice(max_tokens, **kw))

    fails = 0
    # Resolve the package's declared sampling default (llm_config.json["sampling"] or model.json preset options.sampling;
    # older greedy-default packages omit both -> temperature=0.0, top_p=1.0, top_k=0).
    samp_def = dict(P.cfg.get("sampling") or {})
    if not samp_def:
        try:
            _card = json.load(open(os.path.join(a.pkg, "model.json")))
            _pre = next(iter((_card.get("presets") or {}).values()), {})
            samp_def = dict((_pre.get("options") or {}).get("sampling") or {})
        except Exception:  # noqa: BLE001
            samp_def = {}
    def_t = float(samp_def.get("temperature", 0.0))
    def_p = float(samp_def.get("top_p", 1.0))
    def_k = int(samp_def.get("top_k", 0))

    greedy = ask(temperature=0)
    if def_t <= 0.0:
        default_ok = (ask() == greedy)
        default_name = "omitted sampling == greedy (declared default T=0)"
    else:
        default_ok = (ask(seed=4242) == ask(temperature=def_t, top_p=def_p, top_k=def_k, seed=4242))
        default_name = f"omitted sampling == declared default (T={def_t}, top_p={def_p}, top_k={def_k})"
    checks = [(default_name, default_ok),
              ("top_k 1 == greedy", ask(temperature=1.0, top_k=1, seed=7) == greedy)]
    same = [ask(temperature=1.0, seed=1234) for _ in range(2)]
    checks.append(("same seed reproduces", same[0] == same[1]))
    varied = {ask(temperature=1.5, seed=s) for s in range(12)}
    # A prompt this model answers almost deterministically says nothing about seeds (Muse-Glimmer:
    # llama.cpp itself gave 2 distinct of 12): skip the check when llama.cpp's top token is near-certain.
    top_p1 = None
    if a.llama:
        # The reference is the first token Loom shows: a structural header (p=1) would make every prompt look certain.
        ids0 = P.ids(P.render_messages(msgs, None, thinking))
        prefix, g0 = visible_reference(a.llama, ids0, P)
        top_p1 = max(math.exp(t["logprob"]) for t in g0["completion_probabilities"][0]["top_logprobs"])
    if len(varied) > 1 or top_p1 is None or top_p1 < 0.9:
        checks.append((f"different seeds vary ({len(varied)} distinct of 12)", len(varied) > 1))
    else:
        print(f"SKIP different seeds vary ({len(varied)} distinct of 12): llama.cpp's top first token has p={top_p1:.3f}")
    for name, ok in checks:
        fails += not ok
        print(("OK  " if ok else "FAIL"), name)
    if a.llama and a.draws > 0:
        first = collections.Counter()
        draws = []
        for s in range(a.draws):
            # 8 tokens, not 1: one token is decided by prefill alone, so drafting would never run.
            c = choice(max_tokens=8, temperature=1.0, top_p=1.0, top_k=0, seed=1000 + s)
            t1 = P.ids(text_of(c))
            # A draw that stopped before its 8 tokens ended on the end-of-turn token, which the text drops: count it, so a
            # one-word answer still has a next outcome to compare with llama.cpp's (Qwen3.6-35B-A3B: 'banana', then end).
            if t1 and len(t1) < 8 and c.get("finish_reason") == "stop" and isinstance(P.cfg.get("eos_id"), int):
                t1 = t1 + [P.cfg["eos_id"]]
            if not t1:   # the first token is structural (a channel header stripped from the text)
                if s >= 4:
                    break
                continue
            first[t1[0]] += 1
            draws.append(t1)
        if not first:
            print("SKIP first-token distribution: the first generated token is a structural channel header (not in the text)")
            sys.exit(1 if fails else 0)
        # Loom strips structural channel tokens from text: g0 is llama.cpp at the position of its first visible token.
        probs = {t["id"]: math.exp(t["logprob"]) for t in g0["completion_probabilities"][0]["top_logprobs"]}
        support = set(probs) | set(first)
        tv = 0.5 * sum(abs(probs.get(t, 0.0) - first[t] / a.draws) for t in support)
        # Sampling noise alone gives TV ~ sqrt(k / N); allow 3x that plus a small numerical margin.
        bound = 3 * math.sqrt(max(2, len([p for p in probs.values() if p > 0.01])) / a.draws) / 2 + 0.05
        ok = tv <= bound
        fails += not ok
        top = sorted(support, key=lambda t: -probs.get(t, 0))[:5]
        print(("OK  " if ok else "FAIL"), f"first-token distribution: total variation {tv:.3f} (bound {bound:.3f}); "
              + ", ".join(f"{P.tok.id_to_token(t)!r} llama {probs.get(t, 0):.2f} loom {first[t] / a.draws:.2f}" for t in top))
        # The second token, given the most common first one: decided by verification when the package drafts.
        mode = first.most_common(1)[0][0]
        second = collections.Counter(t[1] for t in draws if t[0] == mode and len(t) > 1)
        n2 = sum(second.values())
        if n2 < 20:
            fails += 1
            print("FAIL", f"second-token distribution: only {n2} draws share the first token {P.tok.id_to_token(mode)!r}; raise --draws")
        else:
            g2 = llama_greedy(a.llama, ids0 + prefix + [mode], 1, P, n_probs=20)[0]
            probs2 = {t["id"]: math.exp(t["logprob"]) for t in g2["completion_probabilities"][0]["top_logprobs"]}
            support2 = set(probs2) | set(second)
            tv2 = 0.5 * sum(abs(probs2.get(t, 0.0) - second[t] / n2) for t in support2)
            bound2 = 3 * math.sqrt(max(2, len([p for p in probs2.values() if p > 0.01])) / n2) / 2 + 0.05
            ok2 = tv2 <= bound2
            fails += not ok2
            top2 = sorted(support2, key=lambda t: -probs2.get(t, 0))[:5]
            print(("OK  " if ok2 else "FAIL"), f"second-token distribution after {P.tok.id_to_token(mode)!r} ({n2} draws): total variation {tv2:.3f} (bound {bound2:.3f}); "
                  + ", ".join(f"{P.tok.id_to_token(t)!r} llama {probs2.get(t, 0):.2f} loom {second[t] / n2:.2f}" for t in top2))
    sys.exit(1 if fails else 0)


if __name__ == "__main__":
    main()
