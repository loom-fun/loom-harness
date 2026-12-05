"""Known-answer cases for scripts/loom/perf_decode.py's step_acc (lifted out with ast: the script starts servers):
step time and draft acceptance from two drafting-counter snapshots, with hrx-loom 0.3.0's nullable proposal count.

usage: python3 perf_decode_cases.py   (one line per case; exit 1 on any failure)
"""
import ast
import os
import sys

src = open(os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "loom", "perf_decode.py")).read()
fn = next(n for n in ast.parse(src).body if isinstance(n, ast.FunctionDef) and n.name == "step_acc")
ns = {}
exec(compile(ast.Module(body=[fn], type_ignores=[]), "perf_decode.py", "exec"), ns)
step_acc = ns["step_acc"]
fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if not ok else ""))


# 250 tokens at 50 tok/s = 5000 ms; 100 accepted drafted tokens -> 150 steps.
c0 = {"draft_proposed_tokens": 1000.0, "draft_accepted_inputs": 400.0, "decode_tokens": 900.0}
c1 = {"draft_proposed_tokens": 1200.0, "draft_accepted_inputs": 500.0, "decode_tokens": 1150.0}
ms, acc = step_acc(c0, c1, 250, 50.0)
check("0.2 / ABI 2: acceptance from the reported proposals", abs(ms - 5000 / 150) < 1e-9 and acc == 0.5, (ms, acc))
a0 = {"draft_accepted_inputs": 400.0, "decode_tokens": 900.0}
a1 = {"draft_accepted_inputs": 500.0, "decode_tokens": 1150.0}
ms, acc = step_acc(a0, a1, 250, 50.0)
check("0.3 ABI 1: no proposal count -> acceptance None (never the depth), step time still measured", abs(ms - 5000 / 150) < 1e-9 and acc is None, (ms, acc))
ms, acc = step_acc({}, {}, 250, 50.0)
check("undrafted server (no counters): step = token, no acceptance", abs(ms - 20.0) < 1e-9 and acc is None, (ms, acc))
ms, acc = step_acc({"draft_proposed_tokens": 5.0, "draft_accepted_inputs": 0.0}, {"draft_proposed_tokens": 5.0, "draft_accepted_inputs": 0.0}, 250, 50.0)
check("nothing proposed between the snapshots: acceptance None", acc is None, acc)
sys.exit(1 if fails else 0)
