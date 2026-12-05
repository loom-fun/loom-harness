"""Patch the loom-benchmark skill's sampling_check.py, compare.py and gates.sh (P0.2 of the quality spec, 2026-11-24).

sampling_check.py: the distribution test draws 8 tokens (one token is decided by prefill alone, so drafting never ran)
and adds the second token's distribution given the most common first token, against llama.cpp's conditional
probabilities: that position is decided by verification.
compare.py: a divergence where the golden recorded no top-5 is no longer counted as a near-tie.
gates.sh: the spec gate records drafting at depths 1-3 (SPEC_DEPTHS) with per-position distribution records, and
compares each against drafting off.

usage: python3 apply_rest.py DIR   (the scripts directory to patch in place)
"""
import os
import sys

d = sys.argv[1]


def patch(name, pairs):
    p = os.path.join(d, name)
    s = open(p).read()
    for a, b in pairs:
        assert s.count(a) == 1, f"{name}: anchor not found once: {a[:70]!r}"
        s = s.replace(a, b)
    open(p, "w").write(s)
    print("patched", p)


patch("sampling_check.py", [
    ('''  3. the empirical first-token distribution at temperature 1 (N draws, distinct seeds) matches
     llama.cpp's probabilities for the same prompt ids (total-variation distance), when --llama is given.''',
     '''  3. the empirical first-token distribution at temperature 1 (N draws, distinct seeds) matches
     llama.cpp's probabilities for the same prompt ids (total-variation distance), when --llama is given;
  4. so does the second token's, given the most common first token: each draw samples 8 tokens, so the second is
     decided by verification (with drafting on), where a broken verifier or residual sampler would show.'''),
    ('''    if a.llama and a.draws > 0:
        first = collections.Counter()
        for s in range(a.draws):
            t1 = P.ids(ask(max_tokens=1, temperature=1.0, top_p=1.0, top_k=0, seed=1000 + s))
            if not t1:   # the first token is structural (a channel header stripped from the text)
                if s >= 4:
                    break
                continue
            first[t1[0]] += 1''',
     '''    if a.llama and a.draws > 0:
        first = collections.Counter()
        draws = []
        for s in range(a.draws):
            # 8 tokens, not 1: one token is decided by prefill alone, so drafting would never run.
            t1 = P.ids(ask(max_tokens=8, temperature=1.0, top_p=1.0, top_k=0, seed=1000 + s))
            if not t1:   # the first token is structural (a channel header stripped from the text)
                if s >= 4:
                    break
                continue
            first[t1[0]] += 1
            draws.append(t1)'''),
    ('''        print(("OK  " if ok else "FAIL"), f"first-token distribution: total variation {tv:.3f} (bound {bound:.3f}); "
              + ", ".join(f"{P.tok.id_to_token(t)!r} llama {probs.get(t, 0):.2f} loom {first[t] / a.draws:.2f}" for t in top))''',
     '''        print(("OK  " if ok else "FAIL"), f"first-token distribution: total variation {tv:.3f} (bound {bound:.3f}); "
              + ", ".join(f"{P.tok.id_to_token(t)!r} llama {probs.get(t, 0):.2f} loom {first[t] / a.draws:.2f}" for t in top))
        # The second token, given the most common first one: decided by verification when the package drafts.
        mode = first.most_common(1)[0][0]
        second = collections.Counter(t[1] for t in draws if t[0] == mode and len(t) > 1)
        n2 = sum(second.values())
        if n2 < 20:
            fails += 1
            print("FAIL", f"second-token distribution: only {n2} draws share the first token {P.tok.id_to_token(mode)!r}; raise --draws")
        else:
            g2 = llama_greedy(a.llama, P.ids(P.render_messages(msgs, None, thinking)) + [mode], 1, P, n_probs=20)[0]
            probs2 = {t["id"]: math.exp(t["logprob"]) for t in g2["completion_probabilities"][0]["top_logprobs"]}
            support2 = set(probs2) | set(second)
            tv2 = 0.5 * sum(abs(probs2.get(t, 0.0) - second[t] / n2) for t in support2)
            bound2 = 3 * math.sqrt(max(2, len([p for p in probs2.values() if p > 0.01])) / n2) / 2 + 0.05
            ok2 = tv2 <= bound2
            fails += not ok2
            top2 = sorted(support2, key=lambda t: -probs2.get(t, 0))[:5]
            print(("OK  " if ok2 else "FAIL"), f"second-token distribution after {P.tok.id_to_token(mode)!r} ({n2} draws): total variation {tv2:.3f} (bound {bound2:.3f}); "
                  + ", ".join(f"{P.tok.id_to_token(t)!r} llama {probs2.get(t, 0):.2f} loom {second[t] / n2:.2f}" for t in top2))'''),
])

patch("spec_check.py", [
    ('''    lines.append(f"  distribution test: {len(run)} tests, Bonferroni cut {cut:.2g}: {'PASS' if ok else 'FAIL'}")''',
     '''    lines.append(f"  distribution test: {len(run)} tests, Bonferroni cut {cut:.2g}: {'PASS' if ok else 'FAIL'}"
                 " (a smoke test: at these sample sizes it catches only gross shifts, total variation around 0.2 or more;"
                 " the evidence that drafting is lossless is the end-to-end distribution test, P0.1)")'''),
])

# P0.1 found drafted T=1 output diverging only from output token ~17 on: the distribution test (tokens 1-4) cannot see
# that, so say so, and report the seed-for-seed divergence rate and first-divergence positions as a metric.
patch("spec_check.py", [
    ('''                 " (a smoke test: at these sample sizes it catches only gross shifts, total variation around 0.2 or more;"
                 " the evidence that drafting is lossless is the end-to-end distribution test, P0.1)")''',
     '''                 " (a smoke test on output tokens 1-4 only: BLIND to divergences that start later, which is where drafted"
                 " T=1 output diverges (P0.1, 2026-11-24: first divergence at output token ~17 or later); it catches only gross"
                 " shifts there, total variation around 0.2 or more. The evidence is P0.1's near-tie classification of each"
                 " first divergence and the verify-vs-decode KLD)")'''),
    ('''    bad = ties = 0
    greedy_ok = {}
    for x, y in zip(a, b):''',
     '''    bad = ties = 0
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
    for x, y in zip(a, b):'''),
    ('''            why = "the per-position distribution test passes" if ok else''',
     '''            why = "the per-position distribution test passes, but it sees output tokens 1-4 only" if ok else'''),
    ('''          + ("" if dist_ok is None else f", distribution test {'PASS' if dist_ok else 'FAIL'}"))''',
     '''          + ("" if dist_ok is None else f", distribution test {'PASS' if dist_ok else 'FAIL'} (tokens 1-4 only)")
          + ("" if not sampled else f"; sampled seed-for-seed {sampled_same}/{sampled} identical"
             + (f", first divergence at {'token' if P else 'word'} {sorted(first_div)}" if first_div else "")))'''),
])

patch("compare.py", [
    ('''        if n >= len(g["top"]):
            gap = 0.0  # no top-5 recorded here (byte-split token); counted as a near-tie''',
     '''        if n >= len(g["top"]):
            # No top-5 recorded at this position (a byte-split token): the divergence cannot be shown to be a near-tie,
            # so it is not one (it used to pass as gap 0.0).
            gap, near = "no reference top-5 at this position", False'''),
])

patch("gates.sh", [
    ('''# Speculative decoding must not change a token: record on the drafting server, then serve the same package with
# drafting off (model_target.json, draft_depth 0) on Loom's port, record again, restore, compare (spec_check.py).
spec_gate() {
  local lean=(); [ "$level" = dev ] && lean=(--lean)
  "$T" "$S/spec_check.py" record "$url" "$model" spec_draft.jsonl "${lean[@]}" || return 1
  "$T" "$S/spec_check.py" card "$pkg" >/dev/null || return 1
  curl -s "$url/metrics" > spec_metrics.txt
  loom_down; local orig=("${loom_argv[@]}") rc
  loom_argv=("${orig[@]/model.json/model_target.json}"); loom_up || return 1
  "$T" "$S/spec_check.py" record "$url" "$model" spec_target.jsonl "${lean[@]}"; rc=$?
  loom_down; loom_argv=("${orig[@]}"); loom_up || return 1
  [ $rc = 0 ] && "$T" "$S/spec_check.py" compare spec_target.jsonl spec_draft.jsonl --metrics-file spec_metrics.txt --pkg "$pkg" ${L:+--llama "$L"}
}''',
     '''# Speculative decoding must not change the output distribution: serve the package drafting at each depth in
# SPEC_DEPTHS (default 1 2 3; model_depth{D}.json), record (with per-position sampled-distribution records), then
# drafting off (model_target.json, draft_depth 0), restore, and compare each depth against drafting off
# (spec_check.py: identical or near-tie greedy, sampled judged by the distribution test, drafting must have run).
spec_gate() {
  local lean=(); [ "$level" = dev ] && lean=(--lean)
  local dist=64; [ "$level" = dev ] && dist=32
  # loom_down fills loom_argv from the running server: take the command line after it, before any loom_up.
  loom_down; local orig=("${loom_argv[@]}") rc=0 d
  for d in ${SPEC_DEPTHS:-1 2 3}; do
    "$T" "$S/spec_check.py" card "$pkg" --depth "$d" >/dev/null || { rc=1; break; }
    loom_argv=("${orig[@]/model.json/model_depth$d.json}"); loom_up || { rc=1; break; }
    "$T" "$S/spec_check.py" record "$url" "$model" "spec_draft_d$d.jsonl" "${lean[@]}" --dist "$dist" || rc=1
    curl -s "$url/metrics" > "spec_metrics_d$d.txt"
    loom_down
    [ $rc = 0 ] || break
  done
  if [ $rc = 0 ]; then
    "$T" "$S/spec_check.py" card "$pkg" >/dev/null || rc=1
    if [ $rc = 0 ]; then
      loom_argv=("${orig[@]/model.json/model_target.json}")
      if loom_up; then "$T" "$S/spec_check.py" record "$url" "$model" spec_target.jsonl "${lean[@]}" --dist "$dist"; rc=$?; else rc=1; fi
      loom_down
    fi
  fi
  # Loom back up on the package as served before, whatever happened above: later gates need it.
  loom_argv=("${orig[@]}"); loom_up || return 1
  [ $rc = 0 ] || return $rc
  for d in ${SPEC_DEPTHS:-1 2 3}; do
    echo "-- spec: drafting at depth $d against drafting off"
    "$T" "$S/spec_check.py" compare spec_target.jsonl "spec_draft_d$d.jsonl" --metrics-file "spec_metrics_d$d.txt" --pkg "$pkg" ${L:+--llama "$L"} || rc=1
  done
  return $rc
}'''),
])
