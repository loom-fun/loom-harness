#!/usr/bin/env python3
"""Serving scenarios a single-request gate never exercises, for a candidate that could become the champion.

usage: scenarios.py PKG [--lengths 1000,2000,8000,16000] [--tokens 96] [--stagger 0,0.3,0.7,1.2] [--log FILE]

Why: the Inkling port shipped a build where concurrent requests hung the GPU. In a mixed epoch (one request in
prefill while others decode, with drafting on) the propose path ran for more spans than were active and read
uninitialized metadata. The gates missed it: the batching check sends short, similar prompts all at once, the
speculative check runs one request at a time, and a gate already passed by a package hash was reused.

Each scenario runs on a fresh server, so a prefix-cache hit never hides the cold path:
  alone      each prompt by itself, in turn: the reference outputs
  staggered  the same prompts, started at staggered offsets so arrivals land mid-prefill and mid-decode of the
             others (mixed epochs, drafting on), in order and then in reverse order
  cancel     a long request is cancelled after a few tokens while another is decoding; the other must finish
             as it does alone, and a fresh request afterwards must too

Judged on:
  1. every request completes with HTTP 200, a finish reason and text; no request stalls (no bytes for
     --stall-s seconds is a hang); the server is still alive and ready at the end (a crash is reported first,
     with the device failure from the server log)
  2. no degenerate output where the alone output was fine: garbage (replacement or control characters, few
     letters) or a collapse into repetition (few distinct words)
Divergence from the alone output is reported but does not fail: on the lab machine a correct, fixed Inkling build
diverged at stable positions even with requests 30 s apart (adaptive draft depth changes the verify shapes and so
flips near-ties), so exact text is not a correctness oracle for a drafting server. Exact numerics are the golden
gate's job; this script catches what breaks serving.
Prints one JSON line with "verdict": "PASS" or "FAIL", and exits 0 or 1.
"""
import argparse
import concurrent.futures as cf
import json
import os
import sys
import threading
import time

import requests

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import Server, model_id, skills_scripts  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("pkg")
# Lengths bench_common.doc() has documents for (1000, 2000, 8000, 16000, 32000).
ap.add_argument("--lengths", default="1000,2000,8000,16000")
ap.add_argument("--tokens", type=int, default=96)
ap.add_argument("--stagger", default="0,0.3,0.7,1.2")
ap.add_argument("--stall-s", type=float, default=300)
ap.add_argument("--log", default=None)
a = ap.parse_args()
sys.path.insert(0, skills_scripts())
from bench_common import doc, thinking_extra  # noqa: E402

model = model_id(a.pkg)
lengths = [int(x) for x in a.lengths.split(",")]
offsets = [float(x) for x in a.stagger.split(",")]
off = thinking_extra("off")
base_log = a.log or os.path.join(os.path.dirname(os.path.abspath(a.pkg)), os.path.basename(os.path.abspath(a.pkg)) + ".scenarios")
# Distinct documents per prompt (different lengths and a different lead line), identical in every scenario.
prompts = [f"Request {i} ({n} tokens).\n" + doc(n) + "\nSummarize the text above in five sentences." for i, n in enumerate(lengths)]
failures = []
crashes = []  # a server that died or stopped serving: the cause, reported before its many consequences
report = {}


def iter_sse_lines(r):
    """Yield SSE lines without requests' 512-byte iter_lines() buffer."""
    raw = getattr(r, "raw", None)
    headers = getattr(r, "headers", None) or {}
    if raw is not None and not headers.get("Content-Encoding"):
        if getattr(raw, "chunked", False) and hasattr(raw, "read_chunked"):
            buf = b""
            for chunk in raw.read_chunked(None):
                if not chunk:
                    continue
                buf += chunk
                while b"\n" in buf:
                    line, buf = buf.split(b"\n", 1)
                    yield line.rstrip(b"\r")
            if buf:
                yield buf.rstrip(b"\r")
            return
        if hasattr(raw, "readline"):
            while True:
                line = raw.readline()
                if not line:
                    break
                yield line.rstrip(b"\r\n")
            return
    try:
        yield from r.iter_lines(chunk_size=1)
    except TypeError:
        yield from r.iter_lines()


def request(url, prompt, cancel_after=None):
    """One streamed greedy request. Returns status, finish, text, tokens, or an error (stall, HTTP, exception)."""
    body = {"model": model, "messages": [{"role": "user", "content": prompt}], "max_tokens": a.tokens, "stream": True, "temperature": 0, **off}
    text, finish, chunks = "", None, 0
    try:
        with requests.post(url + "/v1/chat/completions", json=body, stream=True, timeout=(30, a.stall_s)) as r:
            if r.status_code != 200:
                return {"status": r.status_code, "error": r.text[:300], "text": ""}
            for line in iter_sse_lines(r):
                if not line.startswith(b"data: {"):
                    continue
                d = json.loads(line[6:])
                for ch in d.get("choices", []):
                    dl = ch.get("delta", {})
                    piece = (dl.get("reasoning_content") or "") + (dl.get("content") or "")
                    if piece:
                        chunks += 1
                        text += piece
                    finish = ch.get("finish_reason") or finish
                if cancel_after and chunks >= cancel_after:
                    return {"status": 200, "cancelled": True, "text": text, "chunks": chunks}
    except requests.exceptions.RequestException as e:
        # A read timeout mid-stream surfaces as a ConnectionError wrapping urllib3's ReadTimeoutError.
        if isinstance(e, requests.exceptions.ReadTimeout) or "Read timed out" in str(e):
            return {"status": None, "error": f"stalled: no bytes for {a.stall_s:.0f}s after {chunks} chunks (a hang)", "text": text}
        return {"status": None, "error": f"{type(e).__name__}: {str(e)[:200]}", "text": text}
    return {"status": 200, "finish": finish, "text": text, "chunks": chunks}


def complete(name, r):
    """Hard checks on one request's result."""
    if r.get("cancelled"):
        return
    if r.get("error") or r.get("status") != 200:
        failures.append(f"{name}: {r.get('error') or 'HTTP ' + str(r.get('status'))}")
    elif not r.get("finish"):
        failures.append(f"{name}: no finish reason")
    elif not r.get("text"):
        failures.append(f"{name}: empty output")


def diverge(x, y):
    """Index of the first differing character, or None if equal."""
    if x == y:
        return None
    n = min(len(x), len(y))
    return next((i for i in range(n) if x[i] != y[i]), n)


def degenerate(text):
    """Why a reply looks broken rather than merely different, or None: garbage characters, or a collapse into
    repetition. Only judged on replies long enough to tell."""
    if len(text) < 40:
        return None
    if text.count("\ufffd") > 2 or sum(ch < " " and ch not in "\n\t\r" for ch in text) > 2:
        return "replacement or control characters"
    if sum(ch.isalpha() for ch in text) < 0.4 * len(text):
        return "mostly non-letters"
    w = text.split()
    if len(w) >= 12 and len(set(w)) < 0.25 * len(w):
        return f"repetition ({len(set(w))} distinct of {len(w)} words)"
    return None


def judge(name, results, ref):
    """Degenerate output fails (unless the alone output was degenerate too); divergence is only reported."""
    div = {}
    for i, r in results.items():
        if r.get("cancelled") or r.get("error"):
            continue
        at = diverge(r["text"], ref[i])
        if at is not None:
            div[lengths[i]] = at
        bad = degenerate(r["text"])
        if bad and not degenerate(ref[i]):
            failures.append(f"{name}: request {i} ({lengths[i]} tokens) output is broken ({bad}): {r['text'][:80]!r}; alone it was {ref[i][:80]!r}")
    return {"diverged": div}


def crash_line(s):
    """Why the server stopped serving, from its log: the matching lines, the one with a status first (a device
    failure is logged as a header line, then a line with the status, e.g. DATA_LOSS)."""
    keys = ("driver_failure", "DATA_LOSS", "status=", "device lost", "FATAL", "Aborted", "Segmentation")
    hits = [ln.strip() for ln in s.tail(200_000).splitlines() if any(k in ln for k in keys)]
    if not hits:
        return None
    hits.sort(key=lambda ln: 0 if ("status=" in ln or "DATA_LOSS" in ln) else 1)
    return " | ".join(dict.fromkeys(hits[:2]))[:400]


def alive(s, name):
    problem = None
    try:
        st = requests.get(s.url + "/v1/status", timeout=10).text
        if '"ready"' not in st:
            problem = f"server not ready afterwards: {st[:200]}"
    except requests.exceptions.RequestException as e:
        problem = f"server not answering afterwards ({type(e).__name__})"
    if s.proc.poll() is not None:
        problem = f"loom-serve exited with {s.proc.returncode}"
    if problem:
        why = crash_line(s)
        crashes.append(f"{name}: {problem}{f'; server log: {why}' if why else ''}")


def warm(s):
    request(s.url, "Say hello in one sentence.")


t_all = time.time()
try:
    # 1. References: each prompt alone, on a fresh server.
    with Server(a.pkg, base_log + ".alone.log") as s:
        warm(s)
        ref = {}
        for i, p in enumerate(prompts):
            r = request(s.url, p)
            complete(f"alone {lengths[i]}", r)
            ref[i] = r["text"]
        alive(s, "alone")
    if failures or crashes:
        raise SystemExit  # no references to compare against

    # 2. Staggered arrivals, in order and reversed, each on a fresh server.
    for name, order in (("staggered", list(range(len(prompts)))), ("staggered-reverse", list(reversed(range(len(prompts)))))):
        with Server(a.pkg, base_log + f".{name}.log") as s:
            warm(s)
            results = {}

            def go(i, delay):
                time.sleep(delay)
                results[i] = request(s.url, prompts[i])

            with cf.ThreadPoolExecutor(len(order)) as ex:
                list(ex.map(lambda x: go(*x), zip(order, offsets + [offsets[-1]] * len(order))))
            for i, r in results.items():
                complete(f"{name} {lengths[i]}", r)
            report[name] = judge(name, results, ref)
            alive(s, name)

    # 3. Cancel a long request while another decodes; then a fresh request.
    long_i, other_i, fresh_i = len(prompts) - 1, min(1, len(prompts) - 1), 0
    with Server(a.pkg, base_log + ".cancel.log") as s:
        warm(s)
        results = {}
        t = threading.Thread(target=lambda: results.__setitem__(other_i, request(s.url, prompts[other_i])))
        t.start()
        time.sleep(offsets[1] if len(offsets) > 1 else 0.3)
        cancelled = request(s.url, prompts[long_i], cancel_after=8)
        t.join()
        complete(f"cancel: concurrent {lengths[other_i]}", results[other_i])
        fresh = request(s.url, prompts[fresh_i])
        complete(f"cancel: fresh {lengths[fresh_i]} afterwards", fresh)
        report["cancel"] = {"cancelled_after_chunks": cancelled.get("chunks"), "cancel_error": cancelled.get("error"),
                            **judge("cancel", {other_i: results[other_i], fresh_i: fresh} if other_i != fresh_i else {other_i: results[other_i]}, ref)}
        if cancelled.get("error"):
            failures.append(f"cancel: the request to cancel failed before 8 tokens: {cancelled['error']}")
        alive(s, "cancel")
except RuntimeError as e:  # the server failed to start or register
    failures.append(f"server: {str(e)[:600]}")
except SystemExit:
    pass

bad = crashes + failures
print(json.dumps({"verdict": "FAIL" if bad else "PASS", "failures": bad[:12], "crashed": bool(crashes), "scenarios": report, "seconds": round(time.time() - t_all)}))
sys.exit(1 if bad else 0)
