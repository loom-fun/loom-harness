"""Cases for scripts/loom/numeric_gate.py's analysis (no GPU): the KLD lower bound, the bootstrap, GSM8K parsing."""
import math, os, sys
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "loom"))
import numeric_gate as N

fails = []
def check(name, ok):
    if not ok:
        fails.append(name)

def digest(row, k):
    order = np.argsort(-row)
    lse = float(np.log(np.exp(row.astype(np.float64)).sum()))
    return {"logits": row[order[:k]].astype(np.float32), "ids": order[:k], "lse": lse}

rng = np.random.default_rng(7)
for trial in range(20):
    r = rng.standard_normal(4096) * 3
    c = r + rng.standard_normal(4096) * 0.05
    p = np.exp(r - np.log(np.exp(r).sum())); q = np.exp(c - np.log(np.exp(c).sum()))
    true = float(np.sum(p * (np.log(p) - np.log(q))))
    lb, tail = N.kld_lower_bound(digest(r, 256), digest(c, 256))
    check(f"lower bound {trial}: {lb} <= {true}", lb <= true + 1e-9)
    check(f"close when the tail is small {trial}: {lb} vs {true}, tail {tail}", tail > 0.5 or lb >= 0.5 * true)
same, _ = N.kld_lower_bound(digest(r, 64), digest(r, 64))
check("identical rows: 0", abs(same) < 1e-12)
check("CI of zero-mean noise includes 0", (lambda ci: ci[0] <= 0 <= ci[1])(N.bootstrap_ci(rng.standard_normal(3000) * 0.1, 2000)))
check("CI of a shifted mean excludes 0", N.bootstrap_ci(rng.standard_normal(3000) * 0.1 + 0.02, 2000)[0] > 0)
check("gsm8k ####", N.gsm8k_answer("so 18 eggs\n#### 18") == 18.0)
check("gsm8k last number, commas", N.gsm8k_answer("The total is 1,250 dollars.") == 1250.0)
check("gsm8k none", N.gsm8k_answer("no idea") is None)
tc = {"expect": {"type": "tool_call", "any_of": ["get_weather"], "required": {"get_weather": ["city"]}}}
check("tool call with its required args", N.fixture_passes(tc, 'ok <tool_call>\n{"name": "get_weather", "arguments": {"city": "Oslo"}}\n</tool_call>'))
check("tool call missing a required arg", not N.fixture_passes(tc, '<tool_call>{"name": "get_weather", "arguments": {}}</tool_call>'))
check("a greeting instead of the call (gufo #850)", not N.fixture_passes(tc, "Hello! How can I help you today?"))
check("string arguments", N.fixture_passes(tc, '<tool_call>{"name": "get_weather", "arguments": "{\\"city\\": \\"Oslo\\"}"}</tool_call>'))
ex = {"expect": {"type": "exact", "text": "<tool_call>\n[1]\n</tool_call>"}}
check("exact echo", N.fixture_passes(ex, "<tool_call>\n[1]\n</tool_call>\n"))
check("echo with an extra word", not N.fixture_passes(ex, "Sure: <tool_call>\n[1]\n</tool_call>"))
print("FAIL " + "; ".join(fails) if fails else "OK")
sys.exit(1 if fails else 0)
