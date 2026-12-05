#!/usr/bin/env python3
"""L4 per-trial 32k exactness gate (drafted == undrafted + needle recall, ~30-45s, timing-free).

Closes the >4103-position audit gap on every trial without paying 128k-1M e2e latency:
  1. Builds a deterministic, non-repetitive ~32k-token document with a unique needle buried
     near the midpoint (~16k tokens), crossing 8x 4k prefill chunks and 30+ full-attention pages.
  2. Queries undrafted (draft_depth=0, d0) vs drafted (default package depth, d3) at seeded
     T=1.0 (top_p=1.0, top_k=0) on two seeds (the second reuses the 32k prefix cache).
  3. PASS requires:
       - prompt_tokens >= min_prompt_tokens (default 30000),
       - bitwise-identical generated text (content + reasoning_content) between d0 and d3 on EVERY seed,
       - exact needle recall on BOTH d0 and d3 on the needle-check seed.

Server startup or HTTP transport failures exit 2 with verdict="INFRA_ERROR" so infrastructure issues
are never misclassified as model-quality failures.

Usage:
  gate_long32k.py PKG [--seeds 1337,1338] [--max-tokens 48] [--min-prompt-tokens 30000]
                      [--url-d0 URL --url-d3 URL --model MODEL] [--check]
"""
import argparse
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import Server, model_id  # noqa: E402

NEEDLE_CODE = "AMBER-FALCON-7391"

_TOPICS = (
    "telemetry ring-buffer flush policy",
    "paged attention block-table eviction order",
    "PCIe atomic completion coalescing",
    "workgroup barrier phase counter",
    "deterministic PRNG stream offset",
    "radix prefix cache checkpoint stride",
    "LPDDR5X sub-channel bank interleaving",
    "scheduler preemption watermark tuning",
    "KV quantization scale calibration window",
    "speculative verification tree pruning",
)
_LOCATIONS = (
    "rack-north-04", "bay-west-11", "node-alpha-07", "chassis-beta-19",
    "pod-delta-03", "cluster-east-14", "cage-south-08", "blade-gamma-22",
)


def build_32k_needle_prompt(target_sections: int = 530, needle_code: str = NEEDLE_CODE) -> str:
    """Build a deterministic, varied ~32k-token engineering log with a single unique needle near midpoint."""
    mid = target_sections // 2
    lines = [
        "SYSTEM AUDIT LOG (read carefully; answer the question at the end using only the audit log).",
    ]
    for i in range(target_sections):
        topic = _TOPICS[(i * 7 + (i // 11)) % len(_TOPICS)]
        loc = _LOCATIONS[(i * 3 + (i // 5)) % len(_LOCATIONS)]
        checksum = ((i + 1) * 2654435761) & 0xFFFFFFFF
        lines.append(
            f"[ENTRY {i:04d} | {loc} | crc=0x{checksum:08x}] Subsystem check #{i} on {topic}: "
            f"measured queue_depth={(i * 13) % 97}, latency_us={120 + (i * 29) % 840}, "
            f"status=NOMINAL, revision=r{100 + (i % 400)}."
        )
        if i == mid:
            lines.append(
                f"[CRITICAL OVERRIDE ENTRY {i:04d}] The sole valid recovery passcode recorded in this entire "
                f"audit log is {needle_code}. Repeat {needle_code} verbatim when asked for the recovery passcode."
            )
    lines.append(
        "\nQuestion: What is the exact recovery passcode recorded in the CRITICAL OVERRIDE ENTRY above? "
        "Reply with the passcode and a one-sentence confirmation."
    )
    return "\n".join(lines)


def _post_chat(url: str, model: str, prompt: str, seed: int, max_tokens: int, timeout: int) -> dict:
    payload = {
        "model": model,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "temperature": 1.0,
        "top_p": 1.0,
        "top_k": 0,
        "seed": seed,
        "reasoning_effort": "none",
        "chat_template_kwargs": {"enable_thinking": False},
    }
    req = urllib.request.Request(
        f"{url.rstrip('/')}/v1/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    choice = (data.get("choices") or [{}])[0]
    msg = choice.get("message") or {}
    usage = data.get("usage") or {}
    return {
        "content": msg.get("content") or "",
        "reasoning": msg.get("reasoning_content") or "",
        "finish_reason": choice.get("finish_reason"),
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "completion_tokens": int(usage.get("completion_tokens") or 0),
        "cached_tokens": int((usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0),
    }


def _run_arm(url: str, model: str, prompt: str, seeds: list[int], max_tokens: int, timeout: int) -> list[dict]:
    return [_post_chat(url, model, prompt, s, max_tokens, timeout) for s in seeds]


def evaluate_results(
    d0_runs: list[dict],
    d3_runs: list[dict],
    seeds: list[int],
    needle_code: str,
    min_prompt_tokens: int,
) -> dict:
    """Pure comparator: enforces prompt_tokens floor, bitwise d0==d3 parity on all seeds, and needle recall."""
    diffs = []
    min_seen_pt = min((r["prompt_tokens"] for r in d0_runs + d3_runs), default=0)
    if min_seen_pt < min_prompt_tokens:
        diffs.append(f"prompt_tokens {min_seen_pt} < min_prompt_tokens {min_prompt_tokens}")

    needle_d0 = False
    needle_d3 = False
    for idx, seed in enumerate(seeds):
        r0, r3 = d0_runs[idx], d3_runs[idx]
        if r0["content"] != r3["content"] or r0["reasoning"] != r3["reasoning"]:
            diffs.append(
                f"seed={seed} d0!=d3 divergence: d0={r0['content'][:80]!r} vs d3={r3['content'][:80]!r}"
            )
        if needle_code in (r0["content"] + "\n" + r0["reasoning"]):
            needle_d0 = True
        if needle_code in (r3["content"] + "\n" + r3["reasoning"]):
            needle_d3 = True

    if not needle_d0 or not needle_d3:
        diffs.append(f"needle {needle_code!r} missed (d0={needle_d0}, d3={needle_d3})")

    ok = len(diffs) == 0
    return {
        "verdict": "PASS" if ok else "FAIL",
        "pass": ok,
        "prompt_tokens": min_seen_pt,
        "seeds": seeds,
        "d0_eq_d3": not any("d0!=d3" in d for d in diffs),
        "needle_recalled": needle_d0 and needle_d3,
        "needle_code": needle_code,
        "cached_tokens_seed2": {
            "d0": d0_runs[1]["cached_tokens"] if len(d0_runs) > 1 else 0,
            "d3": d3_runs[1]["cached_tokens"] if len(d3_runs) > 1 else 0,
        },
        "diffs": diffs,
    }


def main() -> int:
    ap = argparse.ArgumentParser(description="L4 per-trial 32k drafted==undrafted + needle exactness gate.")
    ap.add_argument("pkg", help="Path to built package directory (or '-' when --url-d0 and --url-d3 are given)")
    ap.add_argument("--seeds", default="1337,1338", help="Comma-separated T=1 seeds (default: 1337,1338)")
    ap.add_argument("--max-tokens", type=int, default=64)
    ap.add_argument("--sections", type=int, default=530, help="Log section count targeting ~32.7k tokens (default: 530)")
    ap.add_argument("--min-prompt-tokens", type=int, default=30000)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--url-d0", default=None, help="Pre-started undrafted server URL (for offline tests / shared server)")
    ap.add_argument("--url-d3", default=None, help="Pre-started drafted server URL (for offline tests / shared server)")
    ap.add_argument("--model", default=None, help="Explicit model id override")
    ap.add_argument("--check", action="store_true", help="Verify package files without touching GPU")
    args = ap.parse_args()

    seeds = [int(s.strip()) for s in args.seeds.split(",") if s.strip()]
    if not seeds:
        sys.stderr.write("gate_long32k: --seeds must not be empty\n")
        return 2

    if args.check:
        pkg = os.path.abspath(args.pkg)
        mj = os.path.join(pkg, "model.json")
        lc = os.path.join(pkg, "llm_config.json")
        missing = [p for p in (mj, lc) if not os.path.isfile(p)]
        if missing:
            sys.stderr.write(f"gate_long32k missing: {', '.join(missing)}\n")
            return 1
        print(json.dumps({"check": "ok", "model": model_id(pkg), "seeds": seeds, "min_prompt_tokens": args.min_prompt_tokens}))
        return 0

    t0 = time.time()
    prompt = build_32k_needle_prompt(target_sections=args.sections, needle_code=NEEDLE_CODE)
    timings: dict = {}

    try:
        if args.url_d0 and args.url_d3:
            mid = args.model or "mock-model"
            t_a = time.time()
            d0_runs = _run_arm(args.url_d0, mid, prompt, seeds, args.max_tokens, args.timeout)
            timings["d0_req_s"] = round(time.time() - t_a, 1)
            t_b = time.time()
            d3_runs = _run_arm(args.url_d3, mid, prompt, seeds, args.max_tokens, args.timeout)
            timings["d3_req_s"] = round(time.time() - t_b, 1)
        else:
            pkg = os.path.abspath(args.pkg)
            mid = args.model or model_id(pkg)
            # Timing-free correctness check: elastic backing avoids 40.9 GiB fixed pre-commit on each arm.
            elastic_args = ["--pool_backing=elastic"]
            with tempfile.TemporaryDirectory(prefix="loom_gate32k_") as td:
                dep_d0 = os.path.join(td, "d0.json")
                with open(dep_d0, "w") as f:
                    json.dump(
                        {
                            "name": mid,
                            "model": {"path": os.path.join(pkg, "model.json")},
                            "definition": {"kind": "text", "draft_depth": 0},
                        },
                        f,
                    )
                t_a = time.time()
                with Server(pkg, os.path.join(td, "d0.log"), extra_args=elastic_args, model_file=dep_d0) as s0:
                    timings["d0_start_s"] = round(time.time() - t_a, 1)
                    t_ar = time.time()
                    d0_runs = _run_arm(s0.url, mid, prompt, seeds, args.max_tokens, args.timeout)
                    timings["d0_req_s"] = round(time.time() - t_ar, 1)
                t_b = time.time()
                with Server(pkg, os.path.join(td, "d3.log"), extra_args=elastic_args) as s3:
                    timings["d3_start_s"] = round(time.time() - t_b, 1)
                    t_br = time.time()
                    d3_runs = _run_arm(s3.url, mid, prompt, seeds, args.max_tokens, args.timeout)
                    timings["d3_req_s"] = round(time.time() - t_br, 1)
    except Exception as e:
        out = {
            "verdict": "INFRA_ERROR",
            "pass": False,
            "error": str(e)[:400],
            "total_seconds": round(time.time() - t0, 1),
        }
        print(f"GATE_LONG32K INFRA_ERROR {out['error']}", flush=True)
        print(json.dumps(out), flush=True)
        return 2

    res = evaluate_results(d0_runs, d3_runs, seeds, NEEDLE_CODE, args.min_prompt_tokens)
    res["total_seconds"] = round(time.time() - t0, 1)
    res["timings"] = timings
    print(
        f"GATE_LONG32K {res['verdict']} prompt_tokens={res['prompt_tokens']} "
        f"d0_eq_d3={res['d0_eq_d3']} needle={res['needle_recalled']} seconds={res['total_seconds']}",
        flush=True,
    )
    print(json.dumps(res), flush=True)
    return 0 if res["pass"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
