#!/usr/bin/env python3
"""Decode throughput of one package, for the harness's interleaved comparisons.

usage: perf_decode.py PKG [--full | --part decode,prefill,c4] [--temperature T --seed S] [--depth N] [--context N[,N...]] [--log FILE]

Starts its own server, warms up, and decodes the two requests the Inkling benchmarks used (a 250-token essay with
thinking off, and a code request with thinking on), then stops that server. Prints one JSON line of metrics:
dec_tps, code_tps, dec_step_ms, code_step_ms and acceptance. --full adds pf2k_tps, pf8k_tps and c4_tps (the
bench_fast.py set, about 2.5 min per run); without it a run is about 30 s plus server start, which is what makes
several comparison rounds per trial affordable.

--part picks what to measure (default decode; --full is all three), so a trial measures what its lever targets:
decode (dec/code tps, step time, acceptance), prefill (pf2k_tps, pf8k_tps), c4 (c4_tps, four concurrent requests).
--temperature T --seed S sample every request at T (top_p 1, top_k 0 unless --top-p/--top-k/--min-p) with seed S, the same in every run, so two
lossless builds draw the same tokens and the timing difference is the kernels (the package default is T=1.0; greedy
hides what drafting acceptance does at the real setting). Without them every request is greedy, as before.
--depth N serves the package with its draft depth pinned to N through a deployment file (0: undrafted decode, the
single-row path that drafted numbers hide).
--context N measures one long request instead: a fresh N-token document, then 128 decode tokens. It prints
pf{N/1000}k_tps (prefill throughput) and dec{N/1000}k_tps (decode at that context), for the harness's guard regimes:
a change that speeds up short decode must not slow these down. Several contexts (--context 32000,64000) are measured on
one server, one request each, and printed on one line (a long-context focus decided on dec32k_tps and dec64k_tps).

--heldout FILE decodes the prompts of FILE (a JSON list of {"prompt", "thinking": bool, "max_tokens"}), prompts never
used for tuning, for the harness's held-out rung: it prints ho{i}_tps and ho{i}_acc per prompt and ho_tps (their
geometric mean), and nothing else about them: no prompt text, and the server log goes to /dev/null.

Warm A/B (the harness's measure.warm): --serve starts the server exactly as a measuring run would, prints one JSON
line {"url", "ready_s"} and keeps it until stdin closes. A run with LOOM_PERF_URL set measures that server instead
of starting its own (the same warm-up request, prompts and seeds), so a paired round does not pay two server starts.

--check reads everything a run with these options needs (the package's config, the benchmark documents for --context
and --part prefill) and exits without starting a server: the harness dry-runs every guard this way at startup, so a
missing input (the 64k document the Inkling run lacked) is found before a trial depends on it.
"""
import argparse
import json
import os
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import Server, long_doc, model_id, skills_scripts  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("pkg")
ap.add_argument("--full", action="store_true")
ap.add_argument("--part", default=None)
ap.add_argument("--context", default="0", help="N or N,N,...: long requests of N tokens")
ap.add_argument("--log", default=None)
ap.add_argument("--temperature", type=float, default=None)
ap.add_argument("--seed", type=int, default=1234)
ap.add_argument("--top-p", type=float, default=1.0, help="with --temperature: nucleus cutoff (default 1: off)")
ap.add_argument("--top-k", type=int, default=0, help="with --temperature: top-k (default 0: off)")
ap.add_argument("--min-p", type=float, default=None, help="with --temperature: min_p (default: not sent)")
ap.add_argument("--depth", type=int, default=None)
ap.add_argument("--serve", action="store_true")
ap.add_argument("--check", action="store_true")
ap.add_argument("--heldout", default=None, help="FILE: decode its prompts (held-out rung); prints metrics only, never a prompt")
a = ap.parse_args()
try:
    contexts = [int(x) for x in str(a.context).split(",") if x.strip() and int(x) > 0]
except ValueError:
    sys.exit(f"--context takes N or N,N,..., not {a.context}")
scripts = skills_scripts()
sys.path.insert(0, scripts)
from bench_common import doc, server_draft_counters, stream, thinking_extra  # noqa: E402


def step_acc(c0, c1, tokens, decode_tps):
    """Milliseconds per decode step (a verified position plus the drafted tokens accepted with it) and the draft acceptance
    between two drafting-counter snapshots. The acceptance uses the proposal count the server reports, or is None: hrx-loom
    0.3.0 reports none for a service ABI 1 controller (proposed_tokens null, /metrics omits draft_proposed_tokens), and it is
    never reconstructed from the configured depth. None also when nothing was proposed (no drafting)."""
    acc = c1.get("draft_accepted_inputs", 0) - c0.get("draft_accepted_inputs", 0)
    step_ms = (tokens / decode_tps) * 1000 / max(1.0, tokens - acc)
    if "draft_proposed_tokens" not in c1:
        return step_ms, None
    prop = c1["draft_proposed_tokens"] - c0.get("draft_proposed_tokens", 0)
    return step_ms, (round(acc / prop, 3) if prop > 0 else None)

model = model_id(a.pkg)
heldout = None
if a.heldout:
    try:
        with open(a.heldout) as f:
            heldout = json.load(f)
        assert isinstance(heldout, list) and heldout and all(isinstance(p, dict) and isinstance(p.get("prompt"), str) for p in heldout)
    except Exception:
        # The reason only: an exception's text could quote the file.
        sys.exit("--heldout: the file is missing or not a JSON list of {prompt, thinking, max_tokens}")
log = os.devnull if heldout else a.log or os.path.join(os.path.dirname(os.path.abspath(a.pkg)), os.path.basename(os.path.abspath(a.pkg)) + ".perf.log")
# Sampling for every measured request: the same prompts and seeds in every run (a prompt must never carry anything
# that differs between the arms, such as a build tag or a timestamp, or the arms decode different text).
# The harness varies the seed per measured pair for non-exact trials (measure.varySeed): LOOM_PERF_SEED overrides --seed.
if os.environ.get("LOOM_PERF_SEED"):
    a.seed = int(os.environ["LOOM_PERF_SEED"])
# The model provider's recommended sampling can be measured with --top-p/--top-k/--min-p (Qwen3.5: 0.95, 20, 0);
# the defaults are the full distribution (top_p 1, top_k 0), as before.
samp = {} if a.temperature is None else {"temperature": a.temperature, "top_p": a.top_p, "top_k": a.top_k, "seed": a.seed, **({"min_p": a.min_p} if a.min_p is not None else {})}
off = {**thinking_extra("off"), **samp}
if a.check:
    parts = set((a.part or ("decode,prefill,c4" if a.full else "decode")).split(","))
    if parts - {"decode", "prefill", "c2", "c4", "c8"}:
        sys.exit(f"--part takes decode, prefill, c2, c4 and c8, not {a.part}")
    docs = [long_doc(doc, n) for n in contexts] if contexts else [doc(2000), doc(8000)] if "prefill" in parts else []
    if "c4" in parts and not samp and not os.path.isfile(os.path.join(scripts, "c4_steady.py")):
        sys.exit(f"c4_steady.py not found in {scripts}")
    print(json.dumps({"check": "ok", "model": model, "documents": len(docs), **({"heldout": len(heldout)} if heldout else {}), **({"sampling": samp} if samp else {})}))
    sys.exit(0)

dep = None
if a.depth is not None:
    dep = log + f".d{a.depth}.json"
    with open(dep, "w") as f:
        json.dump({"name": model, "model": {"path": os.path.join(os.path.abspath(a.pkg), "model.json")}, "definition": {"kind": "text", "draft_depth": a.depth}}, f)


class Attached:
    """A server another process started (--serve); nothing to start or stop."""

    def __init__(self, url):
        self.url, self.ready_s = url, None

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


if a.serve:
    import signal

    # A SIGTERM must still stop the server (it runs in its own process group, so it would outlive this script).
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
    with Server(a.pkg, log, model_file=dep) as s:
        print(json.dumps({"url": s.url, "ready_s": round(s.ready_s, 1)}), flush=True)
        sys.stdin.read()
    sys.exit(0)

url = os.environ.get("LOOM_PERF_URL")
with (Attached(url) if url else Server(a.pkg, log, model_file=dep)) as s:
    ready = {} if s.ready_s is None else {"ready_s": round(s.ready_s, 1)}
    stream(s.url, model, [{"role": "user", "content": "Say hello in one sentence."}], 24, extra=off, timeout=180)
    if heldout:
        import math
        res = dict(ready)
        logs = []
        for i, p in enumerate(heldout, 1):
            c0 = server_draft_counters(s.url)
            r = stream(s.url, model, [{"role": "user", "content": p["prompt"]}], int(p.get("max_tokens", 256)), extra={**thinking_extra("on" if p.get("thinking") else "off"), **samp}, timeout=300)
            c1 = server_draft_counters(s.url)
            res[f"ho{i}_tps"] = round(r["decode_tps"], 2)
            res[f"ho{i}_acc"] = step_acc(c0, c1, r["tokens"], r["decode_tps"])[1]
            logs.append(math.log(r["decode_tps"]))
        res["ho_tps"] = round(math.exp(sum(logs) / len(logs)), 2)
        print(json.dumps(res))
        sys.exit(0)
    if contexts:
        res = {}
        for n in contexts:
            k = round(n / 1000)
            r = stream(s.url, model, [{"role": "user", "content": f"L{k}: " + long_doc(doc, n) + "\nSummarize the text above in detail."}], 128, extra=off, timeout=7200)
            res.update({f"pf{k}k_tps": round(r["prompt_tokens"] / r["ttft"], 1), f"dec{k}k_tps": round(r["decode_tps"], 2)})
            if len(contexts) == 1:
                res["prompt_tokens"] = r["prompt_tokens"]
        print(json.dumps({**res, **ready}))
        sys.exit(0)

    parts = set((a.part or ("decode,prefill,c4" if a.full else "decode")).split(","))
    if parts - {"decode", "prefill", "c2", "c4", "c8"}:
        sys.exit(f"--part takes decode, prefill, c2, c4 and c8, not {a.part}")
    res = dict(ready)

    def dec(q, th):
        c0 = server_draft_counters(s.url)
        r = stream(s.url, model, [{"role": "user", "content": q}], 250, extra=th, timeout=300)
        c1 = server_draft_counters(s.url)
        r["step_ms"], r["acc"] = step_acc(c0, c1, r["tokens"], r["decode_tps"])
        return r

    if "decode" in parts:
        d = dec("Write a detailed 300-word essay about the history of the printing press and its effect on European literacy.", off)
        c = dec("Write a Python function to compute the nth Fibonacci number using matrix exponentiation, with type annotations and docstring.", {**thinking_extra("on"), **samp})
        res.update({"dec_tps": round(d["decode_tps"], 2), "code_tps": round(c["decode_tps"], 2), "dec_step_ms": round(d["step_ms"], 2),
                    "code_step_ms": round(c["step_ms"], 2), "dec_acc": d["acc"], "code_acc": c["acc"]})
    if "prefill" in parts:
        p2 = [stream(s.url, model, [{"role": "user", "content": f"P2{i}: " + doc(2000) + "\nOne word summary:"}], 4, extra=off, timeout=180) for i in "AB"]
        res["pf2k_tps"] = round(sum(r["prompt_tokens"] / r["ttft"] for r in p2) / 2, 1)
        p8 = stream(s.url, model, [{"role": "user", "content": "P8A: " + doc(8000) + "\nOne word summary:"}], 4, extra=off, timeout=300)
        res["pf8k_tps"] = round(p8["prompt_tokens"] / p8["ttft"], 1)
    def run_conc(n_streams):
        import concurrent.futures as cf
        q4 = "Write a detailed 300-word essay about the history of the printing press and its effect on European literacy."
        t0 = time.perf_counter()
        with cf.ThreadPoolExecutor(n_streams) as ex:
            rs = list(ex.map(lambda i: stream(s.url, model, [{"role": "user", "content": q4}], 120, extra={**off, "seed": a.seed + i}, timeout=300), range(n_streams)))
        return round(sum(r["tokens"] for r in rs) / (time.perf_counter() - t0), 1)

    if "c2" in parts:
        res["c2_tps"] = run_conc(2)
    if "c4" in parts:
        if samp:
            # c4_steady.py is greedy only: four concurrent sampled requests here instead (seeds differ per stream, the
            # same in every run).
            res["c4_tps"] = run_conc(4)
        else:
            c4 = subprocess.check_output([sys.executable, os.path.join(scripts, "c4_steady.py"), s.url, "4", "--model", model, "--max-tokens", "120"], text=True, timeout=300)
            res["c4_tps"] = round(json.loads(c4.strip().splitlines()[-1])["agg_tps"], 1)
    if "c8" in parts:
        res["c8_tps"] = run_conc(8)
print(json.dumps(res))
