"""End-to-end check that drafting does not change sampled output (quality spec P0.1), over plain HTTP.

The Inkling kit keeps a drafted token only when it equals the target's own sample, whose noise is keyed by (seed,
position[, token]); so at T=1 a drafted run must reproduce the undrafted run seed for seed, unless verify's numerics
flip a near-tie. Configurations, each a fresh server on the same package family (draft depth pinned by a deployment
file):
  undrafted   the default package at draft_depth 0: the reference
  real        the default package at depths 1-3 (the shipping drafter)
  garbage     a DRAFT_FORCE=garbage build at depths 1-3: every proposal a hash, nearly all rejected (rollback path)
  replay      a DRAFT_FORCE=replay build at depths 1-3, fed the undrafted run's own tokens as debug_proposals:
              nearly all accepted (multi-token commit path; the oracle drafter)
Per configuration: per-seed equality with the reference (first differing token for each divergence), the drafting
counters (proposed, accepted), and for undrafted and real a per-position distribution test on many short draws
(spec_stats: chi-square on tokens 1-4 and the joint of 1-2, TV with a bootstrap interval).

The sampler is the package's: top_k 0 is top-64 in the kit today (--topk-label records which sampler was tested).

usage: spec_e2e.py run --default PKG [--garbage PKG] [--replay PKG] --out DIR [--seeds 100] [--dist 1000] [--tokens 48]
       spec_e2e.py report DIR

--prompts FILE replaces the two defaults with a JSON array of {id, messages, enable_thinking?, tools?}.
Messages are text-only chat messages; sampling stays T=1, top_p=1, top_k=0. Custom suites record their
prompts and request counts so completed files cannot be reused for a different suite.
"""
import argparse
import copy
import json
import os
import sys
import time
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import spec_stats as S  # noqa: E402
from loomserve import Server, model_id, skills_scripts  # noqa: E402

PROMPTS = {
    "prose": ("Write a short paragraph about the history of the printing press.", False),
    "code": ("Write a Python function that checks whether a string is a palindrome.", True),
}
DEPTHS = (1, 2, 3)


def load_prompts(path):
    data = json.load(open(path, encoding="utf-8"))
    if not isinstance(data, list) or not data:
        raise ValueError("--prompts must contain a nonempty JSON array")
    out = {}
    for entry in data:
        if not isinstance(entry, dict) or set(entry) - {"id", "messages", "enable_thinking", "tools"}:
            raise ValueError("prompt entries allow only id, messages, enable_thinking and tools")
        name = entry.get("id")
        if not isinstance(name, str) or not name.strip() or name != name.strip() or name in out:
            raise ValueError("prompt ids must be nonempty, unique strings without surrounding whitespace")
        messages = entry.get("messages")
        if not isinstance(messages, list) or not messages or any(not isinstance(m, dict) or m.get("role") not in ("system", "user", "assistant", "tool") or not isinstance(m.get("content"), str) for m in messages):
            raise ValueError(f"prompt {name}: messages must be nonempty text-only chat messages")
        thinking = entry.get("enable_thinking", False)
        if not isinstance(thinking, bool):
            raise ValueError(f"prompt {name}: enable_thinking must be boolean")
        tools = entry.get("tools")
        if tools is not None and (not isinstance(tools, list) or any(not isinstance(t, dict) or t.get("type") != "function" or not isinstance(t.get("function"), dict) or not isinstance(t["function"].get("name"), str) or not t["function"]["name"].strip() or not isinstance(t["function"].get("parameters", {}), dict) for t in tools)):
            raise ValueError(f"prompt {name}: tools must be function definitions")
        out[name] = {"messages": messages, "enable_thinking": thinking}
        if tools is not None:
            out[name]["tools"] = tools
    return out


def prompt_case(cls, prompts=None):
    if prompts is not None:
        return prompts[cls]
    q, think = PROMPTS[cls]
    return {"messages": [{"role": "user", "content": q}], "enable_thinking": think}


def prepare_prompt_suite(out, prompts, a):
    path = os.path.join(out, "prompt-suite.json")
    if prompts is None:
        if os.path.isfile(path):
            raise ValueError("existing custom suite requires --prompts; use a new directory for defaults")
        return
    spec = {"prompts": prompts, "seeds": a.seeds, "dist": a.dist, "tokens": a.tokens}
    if os.path.isfile(path):
        if json.load(open(path, encoding="utf-8")) != spec:
            raise ValueError("output directory belongs to a different prompt/request suite")
    else:
        if any(n.endswith((".jsonl", ".done")) for n in os.listdir(out)):
            raise ValueError("existing results have no custom prompt-suite provenance; use a new output directory")
        with open(path, "x", encoding="utf-8") as f:
            json.dump(spec, f, ensure_ascii=False, indent=1)


def post(url, body, timeout=600):
    req = urllib.request.Request(url + "/v1/chat/completions", data=json.dumps(body).encode(), headers={"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read())


def counters(url):
    from bench_common import draft_counters
    try:
        return draft_counters(urllib.request.urlopen(url + "/metrics", timeout=30).read().decode())
    except OSError:
        return {}


def deployment(pkg, depth, path):
    with open(path, "w") as f:
        json.dump({"name": model_id(pkg), "model": {"path": os.path.join(os.path.abspath(pkg), "model.json")},
                   "definition": {"kind": "text", "draft_depth": depth}}, f)
    return path


def body(model, cls, seed, tokens, P, prompts=None):
    case = prompt_case(cls, prompts)
    b = {**P.default_request(), "model": model, "messages": copy.deepcopy(case["messages"]), "max_tokens": tokens,
         "temperature": 1.0, "top_p": 1.0, "top_k": 0, "seed": seed}
    b["chat_template_kwargs"] = {**(b.get("chat_template_kwargs") or {}), "enable_thinking": case["enable_thinking"]}
    if "tools" in case:
        b["tools"] = copy.deepcopy(case["tools"])
    return b


def ids_of(P, msg, finish, cls, prompts=None):
    case = prompt_case(cls, prompts)
    think = case["enable_thinking"]
    prompt = P.render_messages(case["messages"], case.get("tools"), enable_thinking=think)
    return list(P.ids(P.raw_from_chat(msg, finish == "stop", think, prompt))), list(P.ids(prompt))


def run_config(name, pkg, depth, out, a, P, ref=None, prompts=None):
    """Serve pkg at depth, record the per-seed suite (and the distribution draws for undrafted/real)."""
    prepare_prompt_suite(out, prompts, a)
    path = os.path.join(out, f"{name}_d{depth}.jsonl")
    if os.path.isfile(path) and os.path.isfile(path + ".done"):
        return path
    model = model_id(pkg)
    dep = deployment(pkg, depth, os.path.join(out, f"{name}_d{depth}.deploy.json"))
    with Server(pkg, os.path.join(out, f"{name}_d{depth}.server.log"), model_file=dep) as s, open(path, "w") as f:
        c0 = counters(s.url)
        t0 = time.time()
        for cls in (prompts if prompts is not None else PROMPTS):
            for i in range(a.seeds):
                seed = 1000 + i
                b = body(model, cls, seed, a.tokens, P, prompts)
                if name == "replay":
                    r = ref[(cls, seed)]
                    b["debug_proposals"] = (r["prompt_ids"] + r["ids"])[:512]
                ch = post(s.url, b)["choices"][0]
                ids, pids = ids_of(P, ch["message"], ch["finish_reason"], cls, prompts)
                f.write(json.dumps({"kind": "seed", "cls": cls, "seed": seed, "ids": ids, "prompt_ids": pids, "finish": ch["finish_reason"]}) + "\n")
        c1 = counters(s.url)
        if name in ("undrafted", "real"):
            for cls in (prompts if prompts is not None else PROMPTS):
                for i in range(a.dist):
                    seed = 50_000 + i
                    ch = post(s.url, body(model, cls, seed, 8, P, prompts))["choices"][0]
                    ids, _ = ids_of(P, ch["message"], ch["finish_reason"], cls, prompts)
                    f.write(json.dumps({"kind": "dist", "cls": cls, "seed": seed, "ids": ids}) + "\n")
        # The proposal count is the server's reported value, or null (hrx-loom 0.3.0 with a service ABI 1 controller); never the depth.
        f.write(json.dumps({"kind": "counters", "proposed": c1["draft_proposed_tokens"] - c0.get("draft_proposed_tokens", 0) if "draft_proposed_tokens" in c1 else None,
                            "accepted": c1.get("draft_accepted_inputs", 0) - c0.get("draft_accepted_inputs", 0), "seconds": round(time.time() - t0, 1)}) + "\n")
    open(path + ".done", "w").close()
    return path


def load(path):
    rows = [json.loads(l) for l in open(path)]
    seeds = {(r["cls"], r["seed"]): r for r in rows if r["kind"] == "seed"}
    dist = [r for r in rows if r["kind"] == "dist"]
    cnt = next((r for r in rows if r["kind"] == "counters"), {})
    return seeds, dist, cnt


def compare(ref_path, path, prompts=None):
    rs, rd, _ = load(ref_path)
    ss, sd, cnt = load(path)
    same, divs = 0, []
    for k, r in rs.items():
        x = ss.get(k)
        if x is None:
            continue
        if x["ids"] == r["ids"]:
            same += 1
        else:
            j = next((i for i, (u, v) in enumerate(zip(r["ids"], x["ids"])) if u != v), min(len(r["ids"]), len(x["ids"])))
            divs.append({"cls": k[0], "seed": k[1], "at": j})
    out = {"seeds": len(rs), "identical": same, "divergent": divs[:20], "n_divergent": len(divs),
           "acceptance": cnt.get("accepted", 0) / cnt["proposed"] if cnt.get("proposed") else None, "proposed": cnt.get("proposed"),
           "accepted": cnt.get("accepted", 0)}
    if rd and sd:
        dist = {}
        for cls in (prompts if prompts is not None else PROMPTS):
            a_ = [r["ids"] for r in rd if r["cls"] == cls]
            b_ = [r["ids"] for r in sd if r["cls"] == cls]
            tests = {}
            for pos in range(4):
                xs = [tuple(t[pos:pos + 1]) for t in a_ if len(t) > pos]
                ys = [tuple(t[pos:pos + 1]) for t in b_ if len(t) > pos]
                stat, dof, p = S.two_sample_chi2(xs, ys)
                tv, lo, hi = S.tv_ci(xs, ys, boots=300)
                tests[f"token {pos + 1}"] = {"chi2": round(stat, 2), "dof": dof, "p": p, "tv": round(tv, 4), "tv_ci": [round(lo, 4), round(hi, 4)]}
            xs, ys = [tuple(t[:2]) for t in a_], [tuple(t[:2]) for t in b_]
            stat, dof, p = S.two_sample_chi2(xs, ys)
            tests["tokens 1-2"] = {"chi2": round(stat, 2), "dof": dof, "p": p, "tv": round(S.tv(xs, ys), 4)}
            dist[cls] = tests
        n = sum(1 for c in dist.values() for t in c.values() if t["dof"] > 0)
        cut = 0.001 / max(1, n)
        out["distribution"] = dist
        out["distribution_ok"] = all(t["p"] >= cut for c in dist.values() for t in c.values() if t["dof"] > 0)
        out["bonferroni_cut"] = cut
    return out


def report(out_dir, topk_label="top-64 (kit top_k 0)"):
    ref = os.path.join(out_dir, "undrafted_d0.jsonl")
    res = {"sampler": topk_label, "configs": {}}
    suite_path = os.path.join(out_dir, "prompt-suite.json")
    suite = json.load(open(suite_path, encoding="utf-8")) if os.path.isfile(suite_path) else None
    prompts = suite["prompts"] if suite else None
    if suite:
        res["prompt_suite"] = {"ids": list(prompts), "seeds": suite["seeds"], "dist": suite["dist"], "tokens": suite["tokens"]}
    for name in ("real", "garbage", "replay"):
        for d in DEPTHS:
            p = os.path.join(out_dir, f"{name}_d{d}.jsonl")
            if os.path.isfile(p + ".done"):
                res["configs"][f"{name} d{d}"] = compare(ref, p, prompts)
    return res


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("cmd", choices=["run", "report"])
    ap.add_argument("out", nargs="?")
    ap.add_argument("--default")
    ap.add_argument("--garbage")
    ap.add_argument("--replay")
    ap.add_argument("--out", dest="out_opt")
    ap.add_argument("--seeds", type=int, default=100)
    ap.add_argument("--dist", type=int, default=1000)
    ap.add_argument("--tokens", type=int, default=48)
    ap.add_argument("--topk-label", default="top-64 (kit top_k 0)")
    ap.add_argument("--prompts", help="JSON array of {id, messages, enable_thinking?, tools?}; defaults unchanged")
    a = ap.parse_args()
    prompts = load_prompts(a.prompts) if a.prompts else None
    out = a.out_opt or a.out
    if a.cmd == "report":
        if prompts is not None:
            saved = json.load(open(os.path.join(out, "prompt-suite.json"), encoding="utf-8"))
            if saved["prompts"] != prompts:
                raise ValueError("--prompts does not match the recorded suite")
        r = report(out, a.topk_label)
        json.dump(r, open(os.path.join(out, "report.json"), "w"), indent=1)
        for k, v in r["configs"].items():
            print(f"{k}: {v['identical']}/{v['seeds']} identical, acceptance {v['acceptance'] if v['acceptance'] is None else round(v['acceptance'], 3)}"
                  + ("" if "distribution_ok" not in v else f", distribution {'PASS' if v['distribution_ok'] else 'FAIL'}"))
        return 0
    os.makedirs(out, exist_ok=True)
    sys.path.insert(0, skills_scripts())
    from bench_common import Package
    P = Package(a.default)
    ref = run_config("undrafted", a.default, 0, out, a, P, prompts=prompts)
    rs, _, _ = load(ref)
    for name, pkg in (("real", a.default), ("garbage", a.garbage), ("replay", a.replay)):
        if not pkg:
            continue
        for d in DEPTHS:
            run_config(name, pkg, d, out, a, P, ref=rs, prompts=prompts)
            print(f"done {name} d{d}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
