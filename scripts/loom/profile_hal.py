#!/usr/bin/env python3
"""Per-kernel GPU time for one package in one scenario: loom-serve's HAL dispatch statistics.

usage: profile_hal.py PKG [--scenario dec|pf2k|pf8k|long32k|long64k|c4] [--tokens 72] [--depth N]
                          [--temperature T --seed S] [--timeline OUT.irpf --irpf-reader irpf_trace.py [--gpu-metrics gpu_metrics.py]]

Starts its own server with device profiling on, warms up, runs the scenario's requests, stops the server (the
statistics are printed when it exits) and prints the statistics block, then one JSON line describing what was
profiled, so the harness can turn GPU time into time per token and per verify step, and compare the GPU's busy time
with the wall time the requests took (the rest is host, launch and idle overhead):
  {"scenario", "requests", "prompt_tokens", "completion_tokens", "steps", "wall_ms", "depth"}
Scenarios (the same prompts every run, so two packages are profiled on identical work):
  dec      one short essay request, --tokens decode tokens (drafted at the package's depth unless --depth)
  pf2k     two ~2000-token prompts, 2 output tokens each (prefill)
  pf8k     one ~8000-token prompt, 2 output tokens (prefill)
  long32k / long64k   one 32k / 64k-token prompt, then --tokens decode tokens
  c4       four concurrent essay requests, --tokens each
--timeline (loom_profile's timeline mode): write the raw HAL bundle instead of the statistics (the two cannot be
combined), pause MARK_S after the warm-up so the measured window can be found, sample gpu_metrics during the
measured requests, and print the statistics block rebuilt for the measured window (timeline.py), then one line
{"timeline": {...}} (busy, gaps, host gaps and their neighbours, per-call spread, clocks, a Perfetto trace), then the
meta line. The bundle is read with the workspace's irpf_trace.py.
The flush interval is short because each queue keeps a few thousand records between flushes: a prefill dispatches
thousands of kernels a second, and the excess is dropped (reported as dropped_records, which the harness checks).
"""
import argparse
import concurrent.futures as cf
import json
import os
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import PROFILE_ARGS, Server, long_doc, model_id, skills_scripts  # noqa: E402
import timeline as TL  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("pkg")
ap.add_argument("--scenario", default="dec", choices=["dec", "pf2k", "pf8k", "long32k", "long64k", "c4"])
ap.add_argument("--tokens", type=int, default=72)
ap.add_argument("--depth", type=int, default=None)
ap.add_argument("--temperature", type=float, default=None)
ap.add_argument("--seed", type=int, default=1234)
ap.add_argument("--timeline", help="write the HAL timeline bundle (.irpf) here instead of printing statistics")
ap.add_argument("--irpf-reader", help="the workspace's irpf_trace.py, to read the timeline")
ap.add_argument("--gpu-metrics", help="the workspace's gpu_metrics.py, to sample clocks, power and throttling")
a = ap.parse_args()
if a.timeline and not a.irpf_reader:
    sys.exit("--timeline needs --irpf-reader")
sys.path.insert(0, skills_scripts())
from bench_common import doc, server_draft_counters, stream, thinking_extra  # noqa: E402

pkg = os.path.abspath(a.pkg)
log = f"{pkg}.profile.{a.scenario}.log"
model = model_id(pkg)
samp = {} if a.temperature is None else {"temperature": a.temperature, "top_p": 1.0, "top_k": 0, "seed": a.seed}
off = {**thinking_extra("off"), **samp}
ESSAY = "Write a detailed 300-word essay about the history of the printing press and its effect on European literacy."
dep = None
if a.depth is not None:
    dep = log + f".d{a.depth}.json"
    with open(dep, "w") as f:
        json.dump({"name": model, "model": {"path": os.path.join(pkg, "model.json")}, "definition": {"kind": "text", "draft_depth": a.depth}}, f)


def req(content, max_tokens, seed_offset=0):
    extra = {**off, "seed": a.seed + seed_offset} if samp else off
    return stream(s.url, model, [{"role": "user", "content": content}], max_tokens, extra=extra, timeout=7200)


TIMELINE_ARGS = ["--device_profiling_mode=dispatch-events,queue-events,executable-metadata",
                 "--device_profiling_flush_interval_ms=5", f"--device_profiling_output={a.timeline}"]
sampler = None
with Server(pkg, log, extra_args=TIMELINE_ARGS if a.timeline else PROFILE_ARGS, model_file=dep) as s:
    req("Hi", 4)  # warm-up: loads weights and runs first-use work; its kernels are in the totals (one-time g_prep*)
    c0 = server_draft_counters(s.url)
    if a.timeline:
        time.sleep(TL.MARK_S)  # the marker: the measured window starts after the longest idle gap
        sampler = TL.Sampler(a.gpu_metrics).start() if a.gpu_metrics else None
    t0 = time.perf_counter()
    if a.scenario == "dec":
        rs = [req(ESSAY, a.tokens)]
    elif a.scenario == "pf2k":
        rs = [req(f"P2{i}: " + doc(2000) + "\nOne word summary:", 2) for i in "AB"]
    elif a.scenario == "pf8k":
        rs = [req("P8A: " + doc(8000) + "\nOne word summary:", 2)]
    elif a.scenario in ("long32k", "long64k"):
        n = 32000 if a.scenario == "long32k" else 64000
        rs = [req(f"L{n // 1000}: " + long_doc(doc, n) + "\nSummarize the text above in detail.", a.tokens)]
    else:
        with cf.ThreadPoolExecutor(4) as ex:
            rs = list(ex.map(lambda i: req(ESSAY, a.tokens, i), range(4)))
    wall_ms = (time.perf_counter() - t0) * 1000
    metrics = sampler.stop() if sampler else None
    c1 = server_draft_counters(s.url)
completion = sum(r.get("tokens") or 0 for r in rs)
accepted = c1.get("draft_accepted_inputs", 0) - c0.get("draft_accepted_inputs", 0)
meta = {"scenario": a.scenario, "requests": len(rs), "prompt_tokens": sum(r.get("prompt_tokens") or 0 for r in rs), "completion_tokens": completion,
        "steps": max(1, completion - accepted) if completion else 0, "wall_ms": round(wall_ms, 1), "depth": a.depth}
if a.timeline:
    trace = os.path.splitext(a.timeline)[0] + ".trace.json"
    block, tl = TL.summarise(TL.load(a.irpf_reader, "loom_irpf_reader"), a.timeline, metrics, trace)
    if block is None:
        sys.stderr.write(open(log, errors="replace").read()[-2000:])
        sys.exit(f"{tl}: {a.timeline}")
    print(block)
    print(json.dumps({"timeline": tl}))
    print(json.dumps(meta))
    sys.exit(0)
text = open(log, errors="replace").read()
start = text.find("IREE HAL device statistics")
if start < 0:
    sys.stderr.write(text[-2000:])
    sys.exit("no device statistics in the server log")
print(text[start:])
print(json.dumps(meta))
