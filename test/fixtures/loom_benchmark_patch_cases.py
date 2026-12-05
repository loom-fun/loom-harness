"""Known-answer cases for the patched loom-benchmark scripts (patches/loom-benchmark/new): spec_check.py's chi-square,
distribution test and compare verdicts, and compare.py's match() on a divergence with no reference top-5.

usage: python3 loom_benchmark_patch_cases.py SCRIPTS_DIR   (prints one line per case; exit 1 on any failure)
"""
import ast
import contextlib
import io
import json
import os
import sys
import tempfile
import types

d = sys.argv[1]
sys.path.insert(0, d)
import draft_telemetry as DT  # noqa: E402
import spec_check as SC  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if detail and not ok else ""))


# chi2_sf against textbook critical values (p = 0.05) and a closed form (k = 4: e^-x/2 (1 + x/2)).
for x, k, p in [(3.841, 1, 0.05), (5.991, 2, 0.05), (18.307, 10, 0.05), (2.0, 4, 0.7357588823)]:
    got = SC.chi2_sf(x, k)
    check(f"chi2_sf({x}, {k})", abs(got - p) < 1e-3, f"{got}")
check("chi2_sf deep tail", SC.chi2_sf(100.0, 3) < 1e-20)

# LEVEL=dev (lean) records the shipping sampling too: a T=1, top_p 1, top_k 0 request.
check("lean set has a T=1/top_k 0 request", any(r.get("temperature") == 1.0 and r.get("top_k") == 0 and r.get("top_p") == 1.0 for r in SC.lean_set("m")))
check("dist set: 8 tokens per draw, distinct seeds", all(r["max_tokens"] == 8 for r in SC.dist_set("m", 3)) and len({r["seed"] for r in SC.dist_set("m", 3)}) == 3)

tmp = tempfile.mkdtemp()


def jsonl(name, rows):
    p = os.path.join(tmp, name)
    with open(p, "w") as f:
        for r in rows:
            f.write(json.dumps(r) + "\n")
    return p


def rec(i, text, temperature=0):
    return {"i": i, "request": {"messages": [{"role": "user", "content": "q"}], "temperature": temperature},
            "message": {"content": text}, "finish": "stop", "n": len(text.split()), "content": text, "reasoning": None, "calls": []}


def dist_rows(texts):
    return [{"dist": True, "prompt": "p", "seed": 50_000 + s, "text": t} for s, t in enumerate(texts)]


def run(target, draft, metrics=None):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        rc = SC.compare(target, draft, metrics=metrics)
    return rc, out.getvalue()


def metrics(name, schema, **fields):
    """A /metrics file as loom-serve writes it (schema 1: hrx-loom 0.2; schema 2: 0.3, where an ABI 1 controller's
    null proposal count leaves draft_proposed_tokens out)."""
    p = os.path.join(tmp, name)
    with open(p, "w") as f:
        f.write("# HELP loom_serve_model_observation x\n")
        for k, v in fields.items():
            f.write(f'loom_serve_model_observation{{model="m",kind="text",incarnation="1",topic="text",schema="{schema}",field="{k}",unit="tokens"}} {v}\n')
    return p


drafted = metrics("m_ok.txt", 1, decode_tokens=160, draft_proposed_tokens=100, draft_accepted_inputs=60)
never = metrics("m_never.txt", 1, decode_tokens=50, draft_proposed_tokens=0, draft_accepted_inputs=0)
abi1_ran = metrics("m_abi1.txt", 2, decode_tokens=140, draft_accepted_inputs=40)
abi1_none = metrics("m_abi1_none.txt", 2, decode_tokens=100, draft_accepted_inputs=0)
abi2 = metrics("m_abi2.txt", 2, decode_tokens=145, draft_proposed_tokens=90, draft_accepted_inputs=45)
undrafted = metrics("m_off.txt", 2, decode_tokens=100)

# draft_telemetry (hrx-loom 0.3.0: proposed_tokens is nullable; the reported value only, never the depth).
v1 = DT.draft_counters(open(abi1_ran).read())
check("0.3 ABI 1: no proposal count, accepted tokens counted", v1 == {"decode_tokens": 140.0, "draft_accepted_inputs": 40.0} and DT.proposals_unreported(v1), v1)
check("0.3 ABI 1: acceptance is not computed (no depth estimate)", DT.acceptance_between({}, v1) is None)
check("0.3 ABI 1: accepted per verification pass", DT.per_pass_between({}, v1) == 0.4, DT.per_pass_between({}, v1))
v2 = DT.draft_counters(open(abi2).read())
check("0.3 ABI 2: the reported proposal count is used", DT.acceptance_between({}, v2) == 0.5 and not DT.proposals_unreported(v2), v2)
check("an undrafted server has no drafting counters", DT.draft_counters(open(undrafted).read()) == {})
bc = open(os.path.join(d, "bench_common.py")).read()
check("bench_common takes the counters from draft_telemetry", "from draft_telemetry import" in bc and "def draft_counters" not in bc and "def acceptance_between" not in bc)

# A fixed token mix (64 draws): two-token sequences over a small vocabulary.
base = [f"{a} {b} x y" for a in "aabbbccd" for b in "uuvvvwwz"]
# The same draws under different seeds: an identical distribution, no seed's sequence equal.
permuted = base[1:] + base[:1]
# A shifted distribution: the first token is mostly 'a'.
shifted = [f"a {b} x y" for _ in range(8) for b in "uuvvvwwz"]

greedy = [rec(0, "the same")]
t_same = jsonl("t_same.jsonl", greedy + [rec(1, "s1 s2", 1.0)])
d_same = jsonl("d_same.jsonl", greedy + [rec(1, "s1 s2", 1.0)])
rc, out = run(t_same, d_same, drafted)
check("identical completions pass", rc == 0 and "SPEC_CHECK PASS" in out and "acceptance 60%" in out, out)

rc, out = run(t_same, d_same, never)
check("drafting that never ran fails", rc == 1 and "DRAFTING NEVER RAN" in out, out)

rc, out = run(t_same, d_same, abi1_ran)
check("0.3 ABI 1: accepted drafted tokens show drafting ran; acceptance not reported", rc == 0 and "SPEC_CHECK PASS" in out and "acceptance not reported (40 drafted tokens accepted in 100 verification passes, 0.400 per pass" in out, out)
rc, out = run(t_same, d_same, abi1_none)
check("0.3 ABI 1 with nothing accepted: drafting not shown, fails", rc == 1 and "DRAFTING NOT SHOWN" in out, out)
rc, out = run(t_same, d_same, abi2)
check("0.3 ABI 2: acceptance from the reported proposals", rc == 0 and "acceptance 50% of 90 proposals" in out, out)
rc, out = run(t_same, d_same, undrafted)
check("no drafting counters at all fails", rc == 1 and "DRAFTING NEVER RAN" in out, out)

d_div = jsonl("d_div.jsonl", greedy + [rec(1, "s1 other", 1.0)])
rc, out = run(t_same, d_div, drafted)
check("sampled divergence without --dist records fails", rc == 1 and "no distribution records" in out, out)

t_dist = jsonl("t_dist.jsonl", greedy + [rec(1, "s1 s2", 1.0)] + dist_rows(base))
d_dist = jsonl("d_dist.jsonl", greedy + [rec(1, "s1 other", 1.0)] + dist_rows(permuted))
rc, out = run(t_dist, d_dist, drafted)
check("sampled divergence, same distribution: passes", rc == 0 and "distribution test PASS" in out, out)
check("the divergence rate and first-divergence position are reported, and the test's blind spot is named",
      "sampled seed-for-seed 0/1 identical, first divergence at word [1]" in out and "BLIND to divergences" in out and "(tokens 1-4 only)" in out, out)

d_shift = jsonl("d_shift.jsonl", greedy + [rec(1, "s1 other", 1.0)] + dist_rows(shifted))
rc, out = run(t_dist, d_shift, drafted)
check("shifted first-token distribution fails (labelled a smoke test)", rc == 1 and "REJECT" in out and "distribution test FAIL" in out and "a smoke test" in out, out)

# The distribution test fails a run on its own, with every completion identical.
t_only = jsonl("t_only.jsonl", greedy + dist_rows(base))
d_only = jsonl("d_only.jsonl", greedy + dist_rows(shifted))
rc, out = run(t_only, d_only, drafted)
check("distribution shift with identical completions fails", rc == 1, out)

# A greedy divergence with no near-tie judge (no --pkg/--llama) still fails.
rc, out = run(jsonl("t_g.jsonl", greedy), jsonl("d_g.jsonl", [rec(0, "the other")]), drafted)
check("greedy divergence without a judge fails", rc == 1, out)

# compare.py: match() lifted out of the script (it runs servers at import), with its globals stubbed.
src = open(os.path.join(d, "compare.py")).read()
fn = next(n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name == "match")
ns = {"near_tie": lambda top, g, l, max_gap: True, "a": types.SimpleNamespace(max_gap=1.0), "pkg": None}
exec(compile(ast.Module(body=[fn], type_ignores=[]), "compare.py", "exec"), ns)
match = ns["match"]
g = {"ids": [1, 2, 3, 4], "top": [[[1, -0.1]], [[2, -0.2], [9, -0.3]]]}   # top-5 recorded for positions 0-1 only
n, gap, near = match([1, 2, 8, 4], g)
check("compare.py: divergence without a reference top-5 is not a near-tie", (n, near) == (2, False) and "no reference top-5" in str(gap), f"{n} {gap} {near}")
n, gap, near = match([1, 9, 3, 4], g)
check("compare.py: divergence with a top-5 still goes to near_tie", (n, near) == (1, True) and abs(gap - 0.1) < 1e-9, f"{n} {gap} {near}")
n, gap, near = match([1, 2, 3, 4], g)
check("compare.py: full match", (n, gap, near) == (4, None, True), f"{n} {gap} {near}")

sys.exit(1 if fails else 0)
