"""Offline cases for scripts/loom/spec_e2e.py's comparison: per-seed equality, divergence position, acceptance from the
counters, and the distribution verdict, on synthetic records (seeded)."""
import json
import os
import random
import sys
import tempfile
from types import SimpleNamespace

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "loom"))
os.environ.setdefault("LOOM_BENCH_SCRIPTS", os.path.dirname(__file__))
import spec_e2e as E  # noqa: E402

fails = 0


def check(name, ok, detail=""):
    global fails
    fails += not ok
    print(("ok   " if ok else "FAIL ") + name + (f": {detail}" if not ok else ""))


tmp = tempfile.mkdtemp()
r = random.Random(3)


def write(name, seeds, dist, proposed, accepted):
    with open(os.path.join(tmp, name), "w") as f:
        for (cls, seed), ids in seeds.items():
            f.write(json.dumps({"kind": "seed", "cls": cls, "seed": seed, "ids": ids, "prompt_ids": [1, 2]}) + "\n")
        for cls, seed, ids in dist:
            f.write(json.dumps({"kind": "dist", "cls": cls, "seed": seed, "ids": ids}) + "\n")
        f.write(json.dumps({"kind": "counters", "proposed": proposed, "accepted": accepted}) + "\n")
    open(os.path.join(tmp, name) + ".done", "w").close()


ref = {(c, s): [r.randrange(50) for _ in range(10)] for c in E.PROMPTS for s in range(1000, 1020)}
P = [0.4, 0.3, 0.2, 0.1]
dist = [(c, 50000 + i, r.choices(range(4), weights=P, k=8)) for c in E.PROMPTS for i in range(1500)]
write("undrafted_d0.jsonl", ref, dist, 0, 0)
# real d1: identical seeds, same distribution (fresh draws), acceptance 0.6
dist2 = [(c, 50000 + i, r.choices(range(4), weights=P, k=8)) for c in E.PROMPTS for i in range(1500)]
write("real_d1.jsonl", ref, dist2, 1000, 600)
# real d2: two divergences (at token 4 and token 0), a shifted first-token distribution
div = dict(ref)
k1, k2 = ("prose", 1003), ("code", 1007)
div[k1] = ref[k1][:4] + [99] + ref[k1][5:]
div[k2] = [99] + ref[k2][1:]
dist3 = [(c, 50000 + i, [0] + r.choices(range(4), weights=P, k=7)) for c in E.PROMPTS for i in range(1500)]
write("real_d2.jsonl", div, dist3, 1000, 500)
# garbage d1: identical, acceptance ~0
write("garbage_d1.jsonl", ref, [], 900, 3)
# real d3 on hrx-loom 0.3.0 with a service ABI 1 controller: no proposal count (null), 700 drafted tokens accepted
write("real_d3.jsonl", ref, [], None, 700)

rep = E.report(tmp)
c = rep["configs"]
check("identical seeds and distribution: pass", c["real d1"]["identical"] == 40 and c["real d1"]["distribution_ok"] and abs(c["real d1"]["acceptance"] - 0.6) < 1e-9, c["real d1"])
check("divergences found with their positions", c["real d2"]["n_divergent"] == 2 and sorted(d["at"] for d in c["real d2"]["divergent"]) == [0, 4], c["real d2"]["divergent"])
check("shifted distribution fails", c["real d2"]["distribution_ok"] is False)
check("garbage: identical, acceptance near 0, no distribution test", c["garbage d1"]["identical"] == 40 and c["garbage d1"]["acceptance"] < 0.01 and "distribution_ok" not in c["garbage d1"])
check("0.3 ABI 1: acceptance unknown (null proposals, never the depth), accepted tokens kept", c["real d3"]["acceptance"] is None and c["real d3"]["proposed"] is None and c["real d3"]["accepted"] == 700, c["real d3"])
check("report names the sampler", rep["sampler"].startswith("top-64"))

# Prompt loading and request/render consistency use fakes, never a model or HTTP server.
class FakePackage:
    def default_request(self):
        return {"chat_template_kwargs": {"keep": True}}

    def render_messages(self, messages, tools=None, enable_thinking=None):
        self.rendered = (messages, tools, enable_thinking)
        return json.dumps(self.rendered, sort_keys=True)

    def raw_from_chat(self, message, finished, thinking, prompt):
        self.raw_args = (finished, thinking, prompt)
        return message["content"]

    def ids(self, text):
        return [ord(c) for c in text]


fp = FakePackage()
b = E.body("m", "prose", 1000, 48, fp)
check("default prompts and sampling are unchanged", b == {"chat_template_kwargs": {"keep": True, "enable_thinking": False}, "model": "m", "messages": [{"role": "user", "content": E.PROMPTS["prose"][0]}], "max_tokens": 48, "temperature": 1.0, "top_p": 1.0, "top_k": 0, "seed": 1000})
E.ids_of(fp, {"content": "answer"}, "stop", "code")
check("default rendering still uses the original thinking flag", fp.rendered == ([{"role": "user", "content": E.PROMPTS["code"][0]}], None, True))

prompt_file = os.path.join(tmp, "heldout.json")
tools = [{"type": "function", "function": {"name": "calendar_slots", "parameters": {"type": "object", "properties": {}}}}]
messages = [{"role": "system", "content": "Return a tool call."}, {"role": "user", "content": "Busca un horario."}]
entries = [{"id": "tool_es", "messages": messages, "enable_thinking": True, "tools": tools}, {"id": "chat", "messages": [{"role": "user", "content": "Explain a tide."}]}]
json.dump(entries, open(prompt_file, "w"))
custom = E.load_prompts(prompt_file)
b = E.body("m", "tool_es", 1001, 256, fp, custom)
check("custom chat/tools/thinking retain fixed T1 full-vocab request parameters", b["messages"] == messages and b["tools"] == tools and b["chat_template_kwargs"] == {"keep": True, "enable_thinking": True} and [b[k] for k in ("temperature", "top_p", "top_k", "seed", "max_tokens")] == [1.0, 1.0, 0, 1001, 256])
E.ids_of(fp, {"content": "answer"}, "length", "tool_es", custom)
check("retokenization renders exactly the custom request context", fp.rendered == (messages, tools, True) and fp.raw_args[:2] == (False, True))
b["messages"][0]["content"] = "changed request"
b["tools"][0]["function"]["name"] = "changed request"
check("requests do not mutate the loaded prompt suite", custom["tool_es"]["messages"] == messages and custom["tool_es"]["tools"] == tools)

for label, invalid in [("empty", []), ("duplicates", [entries[0], entries[0]]), ("missing messages", [{"id": "x"}]), ("bad thinking", [{"id": "x", "messages": messages, "enable_thinking": "false"}]), ("sampling override", [{"id": "x", "messages": messages, "temperature": 0}]), ("bad tools", [{"id": "x", "messages": messages, "tools": [{}]}])]:
    bad = os.path.join(tmp, "bad.json")
    json.dump(invalid, open(bad, "w"))
    try:
        E.load_prompts(bad)
        check("reject " + label, False)
    except ValueError:
        check("reject " + label, True)

out = tempfile.mkdtemp()
a = SimpleNamespace(seeds=2, dist=0, tokens=256)
E.prepare_prompt_suite(out, custom, a)
first_manifest = open(os.path.join(out, "prompt-suite.json")).read()
E.prepare_prompt_suite(out, custom, a)
check("same custom suite preserves its provenance", open(os.path.join(out, "prompt-suite.json")).read() == first_manifest)
try:
    E.prepare_prompt_suite(out, None, a)
    check("partial custom suite refuses default-prompt reuse", False)
except ValueError:
    check("partial custom suite refuses default-prompt reuse", True)
try:
    E.prepare_prompt_suite(out, custom, SimpleNamespace(seeds=3, dist=0, tokens=256))
    check("different custom request counts refuse cached result reuse", False)
except ValueError:
    check("different custom request counts refuse cached result reuse", True)
legacy = tempfile.mkdtemp()
open(os.path.join(legacy, "old.jsonl"), "w").close()
try:
    E.prepare_prompt_suite(legacy, custom, a)
    check("legacy results without prompt provenance refuse custom reuse", False)
except ValueError:
    check("legacy results without prompt provenance refuse custom reuse", True)

class FakeServer:
    url = "fake"
    def __init__(self, *args, **kwargs):
        pass
    def __enter__(self):
        return self
    def __exit__(self, *args):
        pass


requests = []
saved = E.Server, E.model_id, E.counters, E.post
E.Server, E.model_id, E.counters = FakeServer, lambda pkg: "m", lambda url: {}
E.post = lambda url, body: (requests.append(body) or {"choices": [{"message": {"content": "equal"}, "finish_reason": "length"}]})
try:
    E.run_config("undrafted", "fake-pkg", 0, out, a, fp, prompts=custom)
    E.run_config("real", "fake-pkg", 1, out, a, fp, prompts=custom)
    check("custom run includes every prompt/seed and dist0 makes no distribution draws", len(requests) == 8 and {row["cls"] for row in E.load(os.path.join(out, "undrafted_d0.jsonl"))[0].values()} == set(custom) and not E.load(os.path.join(out, "undrafted_d0.jsonl"))[1])
    reduced = E.report(out, "full-vocab candidate")
    check("dist0 comparison remains per-seed only", reduced["configs"]["real d1"]["identical"] == 4 and "distribution" not in reduced["configs"]["real d1"])
    check("report retains the custom prompt/request identity", reduced["prompt_suite"] == {"ids": list(custom), "seeds": 2, "dist": 0, "tokens": 256})
    try:
        E.run_config("real", "fake-pkg", 1, out, a, fp)
        check("completed custom suite refuses default cached-result reuse", False)
    except ValueError:
        check("completed custom suite refuses default cached-result reuse", len(requests) == 8)
finally:
    E.Server, E.model_id, E.counters, E.post = saved

sys.exit(1 if fails else 0)
