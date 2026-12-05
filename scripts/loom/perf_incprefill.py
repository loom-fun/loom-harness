#!/usr/bin/env python3
"""Incremental-prefill benchmark for agentic long-context turns (Fix 1).

Measures TTFT (ms) and effective incremental tok/s for appending S in {32, 128, 1024}
fresh tokens onto cached 32k and 128k prefixes on ONE warm elastic-backed server.
Strictly verifies prefix cache hits (`prompt_tokens_details.cached_tokens`) on every
incremental turn and fails closed if a turn misses the cached prefix.

Usage:
  perf_incprefill.py <pkg_dir> [--depths 32k,128k] [--spans 32,128,1024] [--reps 2]
  perf_incprefill.py --base-url <url> --model <id> [--depths 32k,128k] [--spans 32,128,1024]
"""
from __future__ import annotations

import argparse
import copy
import json
import math
import os
import shlex
import socket
import statistics
import subprocess
import sys
import tempfile
import time
import urllib.request
from typing import Any

FILLER = (
    "Subsystem telemetry logs record page-table residency, queue depth, cache line "
    "evictions, and scheduler epoch boundaries across heterogeneous compute units. "
)

SUFFIX_WORDS = (
    "analyze verify summarize compare inspect validate trace compute measure evaluate "
    "schedule dispatch pipeline prefetch coalesce quantize normalize accumulate reduce "
    "partition serialize deserialize checkpoint restore compact rebalance throttle"
).split()


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def resolve_serve_bin(explicit: str) -> str:
    if explicit and os.path.isfile(explicit):
        return explicit
    v = os.environ.get("LOOM_SERVE")
    if v and os.path.isfile(v):
        return v
    for cand in (
        os.path.join(os.path.dirname(sys.executable), "loom-serve"),
        os.path.join(os.environ.get("LOOM_VENV", ""), "bin", "loom-serve"),
    ):
        if cand and os.path.isfile(cand):
            return cand
    return explicit or "loom-serve"


def parse_depth(label: str) -> tuple[str, int]:
    s = label.strip().lower()
    if s.endswith("k"):
        return s, int(s[:-1]) * 1024
    return f"{int(s)//1024}k", int(s)


def make_prefix(target_tokens: int, nonce: str) -> str:
    """Deterministic ~target_tokens prefix (~3.85 chars/tok on Inkling/Qwen BPE)."""
    target_chars = int(target_tokens * 3.85)
    parts = [f"[incprefill-prefix:{nonce}]\n"]
    total = len(parts[0])
    i = 0
    while total < target_chars:
        line = f"Record {i:06d} ({nonce}): {FILLER}\n"
        parts.append(line)
        total += len(line)
        i += 1
    return "".join(parts)


def make_suffix(target_tokens: int, tag: str) -> str:
    """Deterministic uncached suffix of ~target_tokens new tokens."""
    # ~1.3 tokens per word with tag tokens so no accidental cache match across reps/spans.
    n_words = max(8, int(round(target_tokens / 1.32)))
    words = [f"{tag}" if i == 0 else SUFFIX_WORDS[(i * 7 + len(tag)) % len(SUFFIX_WORDS)] for i in range(n_words)]
    return f"\n[turn:{tag}] " + " ".join(words) + "\nReply with OK."


def stream_ttft(
    base_url: str,
    model_id: str,
    content: str,
    max_tokens: int = 2,
    timeout_s: int = 600,
) -> dict[str, Any]:
    """Send streaming chat completion (with usage) and measure exact TTFT to first SSE chunk."""
    body = json.dumps({
        "model": model_id,
        "messages": [{"role": "user", "content": content}],
        "max_tokens": max_tokens,
        "temperature": 0.0,
        "stream": True,
        "stream_options": {"include_usage": True},
        "chat_template_kwargs": {"enable_thinking": False},
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}/v1/chat/completions",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    t0 = time.perf_counter()
    ttft: float | None = None
    prompt_tokens = 0
    cached_tokens = 0
    completion_tokens = 0
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        for raw in resp:
            line = raw.decode("utf-8", errors="replace").strip()
            if not line.startswith("data:"):
                continue
            payload = line[5:].strip()
            if payload == "[DONE]":
                break
            try:
                ev = json.loads(payload)
            except json.JSONDecodeError:
                continue
            choices = ev.get("choices") or []
            if ttft is None and choices:
                delta = choices[0].get("delta") or {}
                if delta.get("content") or delta.get("reasoning_content"):
                    ttft = time.perf_counter() - t0
            usage = ev.get("usage")
            if isinstance(usage, dict):
                if usage.get("prompt_tokens") is not None:
                    prompt_tokens = int(usage["prompt_tokens"])
                if usage.get("completion_tokens") is not None:
                    completion_tokens = int(usage["completion_tokens"])
                det = usage.get("prompt_tokens_details") or {}
                if isinstance(det, dict) and det.get("cached_tokens") is not None:
                    cached_tokens = int(det["cached_tokens"])
    wall = time.perf_counter() - t0
    if ttft is None:
        ttft = wall
    return {
        "ttft_s": ttft,
        "wall_s": wall,
        "prompt_tokens": prompt_tokens,
        "cached_tokens": cached_tokens,
        "completion_tokens": completion_tokens,
    }


def wait_ready(base_url: str, proc: subprocess.Popen[str] | None, log_path: str = "", timeout_s: int = 180) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            tail = open(log_path, errors="replace").read()[-1000:] if log_path and os.path.exists(log_path) else ""
            raise RuntimeError(f"loom-serve exited early rc={proc.returncode}\nserver log:\n{tail}")
        try:
            with urllib.request.urlopen(f"{base_url.rstrip('/')}/v1/status", timeout=2) as r:
                st = r.read().decode("utf-8", errors="replace")
                if '"failed"' in st:
                    raise RuntimeError(f"loom-serve model registration failed:\n{st[:800]}")
                if '"ready"' in st:
                    return
        except RuntimeError:
            raise
        except Exception:
            pass
        time.sleep(0.5)
    raise RuntimeError(f"loom-serve not ready at {base_url} within {timeout_s}s")


def measure_incprefill(
    base_url: str,
    model_id: str,
    depths: list[tuple[str, int]],
    spans: list[int],
    reps: int = 2,
    min_hit_ratio: float = 0.85,
    timeout_s: int = 600,
) -> dict[str, Any]:
    """Warm each depth prefix once, then measure S in spans with verified prefix hits."""
    # Tiny warmup so JIT/kernels are initialized before timing.
    stream_ttft(base_url, model_id, "Warmup ping. Reply OK.", max_tokens=2, timeout_s=120)

    out: dict[str, Any] = {}
    run_id = f"{int(time.time() * 1000) % 1000000}"

    for dlabel, dtok in depths:
        prefix = make_prefix(dtok, f"{dlabel}-{run_id}")
        warm = stream_ttft(base_url, model_id, prefix + "\nReady?", max_tokens=1, timeout_s=timeout_s)
        base_ptok = warm["prompt_tokens"]
        if base_ptok <= 0:
            raise RuntimeError(f"incprefill {dlabel}: warm request returned prompt_tokens=0")
        min_cached = int(base_ptok * min_hit_ratio)

        span_tps_vals: list[float] = []
        hit_ratios: list[float] = []
        for span in spans:
            ttfts_ms: list[float] = []
            tps_list: list[float] = []
            for rep in range(reps):
                suf = make_suffix(span, f"{dlabel}-s{span}-r{rep}-{run_id}")
                r = stream_ttft(base_url, model_id, prefix + suf, max_tokens=1, timeout_s=timeout_s)
                if r["cached_tokens"] < min_cached:
                    raise RuntimeError(
                        f"incprefill {dlabel} S={span} rep={rep}: PREFIX HIT VERIFICATION FAILED "
                        f"(cached_tokens={r['cached_tokens']} < min_cached={min_cached}, base_prompt={base_ptok})"
                    )
                delta_tok = max(1, r["prompt_tokens"] - r["cached_tokens"])
                ttft_s = max(1e-4, r["ttft_s"])
                ttfts_ms.append(ttft_s * 1000.0)
                tps_list.append(delta_tok / ttft_s)
                hit_ratios.append(r["cached_tokens"] / max(1, base_ptok))

            med_ms = round(statistics.median(ttfts_ms), 2)
            med_tps = round(statistics.median(tps_list), 2)
            out[f"inc{dlabel}_s{span}_ttft_ms"] = med_ms
            out[f"inc{dlabel}_s{span}_tps"] = med_tps
            span_tps_vals.append(med_tps)

        geomean_tps = math.exp(sum(math.log(max(1e-3, v)) for v in span_tps_vals) / len(span_tps_vals))
        out[f"inc{dlabel}_tps"] = round(geomean_tps, 2)
        out[f"inc{dlabel}_hit_ratio"] = round(min(hit_ratios), 4)

    return out


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Incremental-prefill benchmark (S={32,128,1024} on cached 32k/128k)")
    ap.add_argument("pkg", nargs="?", default="", help="Package directory containing model.json")
    ap.add_argument("--base-url", default="", help="Already-running OpenAI server URL")
    ap.add_argument("--model", default="", help="Model id override")
    ap.add_argument("--depths", default="32k,128k", help="Comma-separated cached prefix depths")
    ap.add_argument("--spans", default="32,128,1024", help="Comma-separated appended token spans")
    ap.add_argument("--reps", type=int, default=2, help="Repetitions per (depth, span)")
    ap.add_argument("--min-hit-ratio", type=float, default=0.85)
    ap.add_argument("--serve", default="")
    ap.add_argument("--serve-args", default="--workers=8 --pool_backing=elastic")
    ap.add_argument("--timeout", type=int, default=600)
    args = ap.parse_args(argv)

    depths = [parse_depth(x) for x in args.depths.split(",") if x.strip()]
    spans = [int(x.strip()) for x in args.spans.split(",") if x.strip()]
    max_needed_ctx = max(d for _, d in depths) + max(spans) + 4096

    proc: subprocess.Popen[str] | None = None
    tmp_mj = ""
    logf = None
    log_path = ""
    try:
        model_id = args.model
        if args.base_url:
            base_url = args.base_url
            model_id = model_id or "Inkling-2-Mini"
        else:
            if not args.pkg:
                sys.stderr.write("perf_incprefill: pkg or --base-url required\n")
                return 2
            mj_path = os.path.join(args.pkg, "model.json")
            mj = json.load(open(mj_path))
            model_id = model_id or (mj.get("model") or {}).get("id") or "Inkling-2-Mini"
            # Raise preset max_tokens in a temp copy inside pkg_dir so 128k+ prefix fits cleanly.
            mj_run = copy.deepcopy(mj)
            for pr in (mj_run.get("presets") or {}).values():
                if isinstance(pr, dict) and isinstance(pr.get("execution"), dict):
                    cur = int(pr["execution"].get("max_tokens") or 0)
                    if cur < max_needed_ctx:
                        pr["execution"]["max_tokens"] = max_needed_ctx
            tmp_mj = os.path.join(args.pkg, f"model_incprefill_{os.getpid()}.json")
            open(tmp_mj, "w").write(json.dumps(mj_run, indent=2) + "\n")

            port = pick_free_port()
            base_url = f"http://127.0.0.1:{port}"
            serve_bin = resolve_serve_bin(args.serve)
            extra = shlex.split(args.serve_args) if args.serve_args else []
            if not any(a.startswith("--device") for a in extra) and sys.platform == "linux":
                extra.append("--device=amdgpu://?completion_spin_ns=4294967295")
            cmd = [serve_bin, f"--model={tmp_mj}", f"--listen=127.0.0.1:{port}", *extra]
            fd, log_path = tempfile.mkstemp(prefix="perf_incprefill_", suffix=".log")
            logf = os.fdopen(fd, "w")
            proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, text=True)
            wait_ready(base_url, proc, log_path=log_path, timeout_s=180)

        res = measure_incprefill(
            base_url, model_id, depths=depths, spans=spans, reps=args.reps,
            min_hit_ratio=args.min_hit_ratio, timeout_s=args.timeout,
        )
        print(json.dumps(res), flush=True)
        return 0
    finally:
        if proc is not None:
            proc.terminate()
            try:
                proc.wait(timeout=20)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=10)
        if logf is not None:
            logf.close()
        if log_path and os.path.exists(log_path):
            try:
                os.unlink(log_path)
            except OSError:
                pass
        if tmp_mj and os.path.exists(tmp_mj):
            try:
                os.unlink(tmp_mj)
            except OSError:
                pass


if __name__ == "__main__":
    raise SystemExit(main())
