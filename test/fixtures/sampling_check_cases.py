"""Known-answer cases for patches/loom-benchmark/new/sampling_check.py's distribution checks, with fake Loom and
llama.cpp endpoints and a structural header token that loom-serve strips from text (Inkling's <|message_model|>).

usage: python3 sampling_check_cases.py SCRIPTS_DIR   (prints one line per case; exit 1 on any failure)
"""
import contextlib
import io
import math
import sys
import types

d = sys.argv[1]
VOCAB = {"PROMPT": 100, "<H>": 1, "<C>": 2, "The": 3, "A": 4, "cat": 5, "dog": 6, "<E>": 7}
NAMES = {v: k for k, v in VOCAB.items()}
H, C, THE, A, CAT, DOG, END, PROMPT = 1, 2, 3, 4, 5, 6, 7, [100]
calls = []
after_the = {CAT: 1.0}   # llama.cpp's next-token distribution after the header and the first word


def lp(dist):
    return {"completion_probabilities": [{"top_logprobs": [{"id": t, "logprob": math.log(p)} for t, p in dist.items()]}]}


def llama_greedy(url, ids, n, pkg, n_probs=5, **extra):
    """llama.cpp generates the header pair, then text; its distributions are conditional on the exact prefix."""
    calls.append(list(ids))
    if ids == PROMPT:   # the raw first position is the structural header, certain
        return lp({H: 1.0}), [H, C, THE, CAT][:n], []
    if ids == PROMPT + [H, C]:
        return lp({THE: 0.6, A: 0.4}), [THE], []
    if ids == PROMPT + [H, C, THE]:
        return lp(after_the), [max(after_the, key=after_the.get)], []
    if ids == PROMPT + [H, C, A]:
        return lp({DOG: 1.0}), [DOG], []
    return lp({H: 1.0}), [H], []   # any misaligned query sees the header again


class Package:
    def __init__(self, path):
        self.cfg = {"sampling": {"temperature": 1.0, "top_p": 1.0, "top_k": 0}, "eos_id": END}
        self.chat = {"thinking": "toggle", "nonspecial_tokens": ["<H>", "<C>"]}
        self.model_id = "m"
        self.tok = types.SimpleNamespace(id_to_token=lambda t: NAMES.get(t, f"#{t}"))

    def render_messages(self, msgs, tools, thinking):
        return "PROMPT"

    def ids(self, text):
        return [VOCAB[w] for w in text.split()]


fake_bc = types.ModuleType("bench_common")
fake_bc.Package, fake_bc.llama_greedy = Package, llama_greedy
sys.modules["bench_common"] = fake_bc
answers = {}


class Resp:
    def __init__(self, text, finish=None):
        self.text, self.finish = text, finish

    def json(self):
        return {"choices": [{"message": {"content": self.text}, **({"finish_reason": self.finish} if self.finish else {})}]}


def post(url, timeout=None, json=None):
    """Loom: greedy and top_k 1 give 'The cat'; a sampled draw follows the configured first-token rule per seed."""
    if json.get("temperature") == 0 or json.get("top_k") == 1:
        return Resp("The cat")
    out = answers["rule"](json.get("seed", 0))
    return Resp(*out) if isinstance(out, tuple) else Resp(out)


fake_rq = types.ModuleType("requests")
fake_rq.post = post
sys.modules["requests"] = fake_rq
sys.path.insert(0, d)
import sampling_check as SC  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if detail and not ok else ""))


def run(rule, draws=50):
    answers["rule"] = rule
    calls.clear()
    sys.argv = ["sampling_check.py", "/pkg", "http://loom", "--llama", "http://llama", "--draws", str(draws)]
    out = io.StringIO()
    code = 0
    with contextlib.redirect_stdout(out):
        try:
            SC.main()
        except SystemExit as e:
            code = e.code or 0
    return code, out.getvalue()


# Loom draws 'The' for 60% of seeds and 'A' for 40%, exactly llama.cpp's visible-position distribution.
code, out = run(lambda s: "The cat" if (s - 1000) % 5 < 3 else "A dog")
check("the first visible token is compared with llama.cpp after its structural header: pass", code == 0 and "OK   first-token distribution: total variation 0.000" in out, out)
check("the second token is conditioned on the header and the first token", PROMPT + [H, C, THE] in calls and PROMPT + [THE] not in calls, str(calls))
check("the seeds check uses the visible reference, not the certain header", "different seeds vary" in out and "SKIP different seeds vary" not in out, out)
check("the header is never in the compared support", "'<H>'" not in out, out)

# A real distribution error is still caught at the same bound: Loom always says 'A'.
code, out = run(lambda s: "A dog")
check("a shifted first-token distribution still fails", code == 1 and "FAIL first-token distribution: total variation 0.600" in out, out)

# A one-word answer (the draw stops after the first word): the end-of-turn is its next outcome, compared with llama.cpp's.
after_the = {END: 1.0}
code, out = run(lambda s: ("The", "stop") if (s - 1000) % 5 < 3 else ("A dog", "stop"))
check("a draw that stopped counts the end-of-turn as its next token: pass", code == 0 and "OK   second-token distribution after 'The' (30 draws): total variation 0.000" in out, out)
# ... and a wrong next outcome is still caught: llama.cpp would continue with 'cat', Loom ends.
after_the = {CAT: 0.9, END: 0.1}
code, out = run(lambda s: ("The", "stop") if (s - 1000) % 5 < 3 else ("A dog", "stop"))
check("ending where llama.cpp continues still fails the second-token check", code == 1 and "FAIL second-token distribution after 'The'" in out, out)
# A draw cut by max_tokens (finish 'length') or with no finish reason gets no end-of-turn: the old behaviour.
after_the = {CAT: 1.0}
code, out = run(lambda s: ("The", "length") if (s - 1000) % 5 < 3 else ("A dog", "length"))
check("no end-of-turn without finish 'stop': too few second tokens, as before", code == 1 and "only 0 draws share the first token 'The'" in out, out)

# Without structural tokens the reference is the raw first position, one llama.cpp call, as before.
plain = Package.__init__


def no_struct(self, path):
    plain(self, path)
    self.chat = {"thinking": "toggle"}


Package.__init__ = no_struct
calls.clear()
prefix, g = SC.visible_reference("http://llama", PROMPT, Package("/pkg"))
check("no structural tokens: the raw first position, one call", prefix == [] and calls == [PROMPT], str(calls))
Package.__init__ = plain

sys.exit(1 if fails else 0)
