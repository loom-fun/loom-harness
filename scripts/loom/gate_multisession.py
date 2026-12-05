#!/usr/bin/env python3
"""Per-trial multi-session solo-vs-concurrent exactness gate (neon-sched).

Verifies that every concurrent session (N=2, 4, 8 at 8k and N=2 at 32k, seeded
T=1.0 top_p=1.0 top_k=0) produces the EXACT same output text (SHA-256) when run
concurrently alongside an arriving cold long-prefill session as when run solo.

Catches mixed prefill+decode epoch exactness bugs (such as Q8-matvec vs FP16-WMMA
route divergence or non-256-aligned prefill splits on champion t247) in ~45-65s on
a single elastic-backed loom-serve instance.

Usage:
  gate_multisession.py --pkg <pkg_dir> [--serve <loom-serve>] [--serve-args "..."] [--base-url <url>]
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import shlex
import socket
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from typing import Any

SHORT_PROMPTS = [
    "Write a concise Python function to compute the longest increasing subsequence and prove its O(n log n) complexity.",
    "Explain the difference between a mutex, a spinlock, and a read-write lock in Linux kernel code with short examples.",
    "Derive the closed-form solution for the sum of squares 1^2 + 2^2 + ... + n^2 by mathematical induction.",
    "Implement a thread-safe bounded ring buffer in C++20 using std::atomic acquire/release ordering.",
    "Describe how TCP congestion control transitions between slow start, congestion avoidance, and fast recovery.",
    "Write a small SQL query using window functions to compute a 7-day rolling average per user_id.",
    "Explain how B+ tree node splits preserve height balance and show an insertion trace of 8 keys.",
]

FILLER_PARAGRAPH = (
    "In distributed storage engines, write-ahead logs serialize state mutations before "
    "background compaction merges sorted string tables into immutable level files. "
    "Checksum verification protects each 4096-byte page against silent corruption while "
    "bloom filters prune unnecessary disk seeks during point lookups across levels. "
)


EXIT_INFRA = 75


class InfraError(RuntimeError):
    """Server failed to start, crashed, timed out, or could not be reached (not a model divergence)."""


def pick_free_port() -> int:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
        s.bind(("127.0.0.1", 0))
        return int(s.getsockname()[1])


def make_long_prompt(target_tokens: int, nonce: str) -> str:
    """Build a deterministic ~target_tokens prompt with a unique nonce so prefix cache misses."""
    # ~1.35 tokens per word / ~4.2 chars per token on Qwen/Inkling BPE.
    target_chars = int(target_tokens * 3.85)
    header = f"[session-nonce:{nonce}] Technical archive excerpt for exactness verification:\n"
    footer = f"\n[end-nonce:{nonce}] Summarize the three main storage mechanisms described above in 3 bullet points."
    chunks: list[str] = [header]
    total = len(header) + len(footer)
    idx = 0
    while total < target_chars:
        line = f"Section {idx:05d} ({nonce}): {FILLER_PARAGRAPH}\n"
        chunks.append(line)
        total += len(line)
        idx += 1
    chunks.append(footer)
    return "".join(chunks)


def build_scenarios(quick: bool = False) -> list[dict[str, Any]]:
    """Return the N=2/4/8 (8k) + N=2 (32k) HoL solo-vs-concurrent scenarios."""
    scenarios = [
        {"name": "c2_hol_8k", "dec_peers": 1, "pf_tokens": 8192, "base_seed": 210, "max_tokens": 64 if quick else 96},
        {"name": "c4_hol_8k", "dec_peers": 3, "pf_tokens": 8192, "base_seed": 310, "max_tokens": 64 if quick else 96},
        {"name": "c8_hol_8k", "dec_peers": 7, "pf_tokens": 8192, "base_seed": 510, "max_tokens": 64 if quick else 96},
        {"name": "c2_hol_32k", "dec_peers": 1, "pf_tokens": 32768, "base_seed": 710, "max_tokens": 64 if quick else 96},
    ]
    return scenarios


def post_chat(
    base_url: str,
    model_id: str,
    prompt: str,
    seed: int,
    max_tokens: int,
    timeout_s: int = 240,
) -> dict[str, Any]:
    body = json.dumps({
        "model": model_id,
        "messages": [{"role": "user", "content": prompt}],
        "max_tokens": max_tokens,
        "temperature": 1.0,
        "top_p": 1.0,
        "top_k": 0,
        "seed": seed,
        "stream": False,
    }).encode("utf-8")
    req = urllib.request.Request(
        f"{base_url.rstrip('/')}/v1/chat/completions",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    t0 = time.monotonic()
    with urllib.request.urlopen(req, timeout=timeout_s) as resp:
        raw = resp.read().decode("utf-8")
    dt = time.monotonic() - t0
    data = json.loads(raw)
    msg = (data.get("choices") or [{}])[0].get("message") or {}
    text = (msg.get("reasoning_content") or "") + "\n---\n" + (msg.get("content") or "")
    usage = data.get("usage") or {}
    return {
        "sha256": hashlib.sha256(text.encode("utf-8")).hexdigest()[:16],
        "prompt_tokens": int(usage.get("prompt_tokens") or 0),
        "completion_tokens": int(usage.get("completion_tokens") or 0),
        "wall_s": round(dt, 3),
        "preview": text[:120],
    }


def read_log_tail(log_path: str, n: int = 1200) -> str:
    if not log_path or not os.path.exists(log_path):
        return ""
    try:
        return open(log_path, errors="replace").read()[-n:]
    except OSError:
        return ""


def wait_ready(base_url: str, proc: subprocess.Popen[str] | None, log_path: str = "", timeout_s: int = 180) -> None:
    deadline = time.monotonic() + timeout_s
    while time.monotonic() < deadline:
        if proc is not None and proc.poll() is not None:
            tail = read_log_tail(log_path)
            raise InfraError(f"loom-serve exited early with rc={proc.returncode}\nserver log:\n{tail}")
        try:
            # Prefer /v1/status (loom-serve 0.3.0 reports "ready" only once model registration finishes).
            with urllib.request.urlopen(f"{base_url.rstrip('/')}/v1/status", timeout=2) as r:
                st = r.read().decode("utf-8", errors="replace")
                if '"failed"' in st:
                    raise InfraError(f"loom-serve model registration failed:\n{st[:800]}\nserver log:\n{read_log_tail(log_path, 600)}")
                if '"ready"' in st:
                    return
        except InfraError:
            raise
        except urllib.error.HTTPError as e:
            if e.code == 404:
                try:
                    with urllib.request.urlopen(f"{base_url.rstrip('/')}/v1/models", timeout=2) as r2:
                        if r2.status == 200:
                            return
                except Exception:
                    pass
        except Exception:
            pass
        time.sleep(0.5)
    raise InfraError(f"loom-serve not ready at {base_url} within {timeout_s}s\nserver log:\n{read_log_tail(log_path)}")


def run_scenario(
    base_url: str,
    model_id: str,
    sc: dict[str, Any],
    stagger_s: float = 0.15,
    timeout_s: int = 240,
) -> dict[str, Any]:
    """Run all sessions in `sc` solo first, then concurrently with HoL prefill arrival, and compare SHA-256s."""
    name = sc["name"]
    n_dec = int(sc["dec_peers"])
    pf_tok = int(sc["pf_tokens"])
    base_seed = int(sc["base_seed"])
    max_tok = int(sc["max_tokens"])

    # Build distinct tasks: n_dec short decode peers + 1 cold long-prefill arrival.
    # Use unique nonces between solo and concurrent ONLY on the prefill prompt? NO — the prompt
    # MUST be byte-identical between solo and concurrent so output tokens are deterministic!
    # To avoid prefix-cache masking on the concurrent run, warm/bust is avoided by using a distinct
    # prompt per scenario and checking solo AFTER concurrent OR running concurrent FIRST (cold!)
    # and solo SECOND — wait: if concurrent runs FIRST, the long prefill is 100% COLD during HoL!
    # Running solo SECOND hits prefix cache (or we verify both cold/warm are identical — and solo
    # is even faster!). Even better: solo runs FIRST on decode peers, concurrent runs ALL sessions
    # with the long prefill COLD (never seen before!), then solo runs the long prefill.
    tasks: list[dict[str, Any]] = []
    for i in range(n_dec):
        # Pad each decode peer prompt to ~300 tokens (matching neon-sched's p_med=300 in sched_matrix.py)
        # so solo and concurrent initial prefills both stay >= INK_GEMM_MIN_T (128) and this gate isolates
        # pure mixed prefill+decode HoL exactness cleanly.
        pad = make_long_prompt(280, f"{name}-dec{i}-seed{base_seed + i}")
        p = f"{pad}\n\nAdditional task: {SHORT_PROMPTS[i % len(SHORT_PROMPTS)]}"
        tasks.append({"role": f"dec{i}", "seed": base_seed + i, "prompt": p, "delay_s": 0.0})
    pf_prompt = make_long_prompt(pf_tok, f"{name}-pf-seed{base_seed + 99}")
    tasks.append({"role": f"pf_{pf_tok}", "seed": base_seed + 99, "prompt": pf_prompt, "delay_s": stagger_s})

    # 1. Run CONCURRENT first so the arriving pf_8k / pf_32k prompt is 100% COLD (forces real mixed HoL epochs!).
    conc_res: dict[str, dict[str, Any]] = {}
    def _run_one(t: dict[str, Any]) -> tuple[str, dict[str, Any]]:
        if t["delay_s"] > 0:
            time.sleep(t["delay_s"])
        return t["role"], post_chat(base_url, model_id, t["prompt"], t["seed"], max_tok, timeout_s=timeout_s)

    with concurrent.futures.ThreadPoolExecutor(max_workers=len(tasks)) as ex:
        futs = [ex.submit(_run_one, t) for t in tasks]
        for fut in concurrent.futures.as_completed(futs):
            role, res = fut.result()
            conc_res[role] = res

    # 2. Run each task SOLO sequentially on the same server to obtain the exact reference SHA-256.
    solo_res: dict[str, dict[str, Any]] = {}
    for t in tasks:
        solo_res[t["role"]] = post_chat(base_url, model_id, t["prompt"], t["seed"], max_tok, timeout_s=timeout_s)

    mismatches: list[dict[str, Any]] = []
    matched = 0
    for t in tasks:
        role = t["role"]
        s_sha = solo_res[role]["sha256"]
        c_sha = conc_res[role]["sha256"]
        if s_sha == c_sha and solo_res[role]["completion_tokens"] > 0:
            matched += 1
        else:
            mismatches.append({
                "role": role,
                "seed": t["seed"],
                "solo_sha256": s_sha,
                "conc_sha256": c_sha,
                "solo_tok": solo_res[role]["completion_tokens"],
                "conc_tok": conc_res[role]["completion_tokens"],
            })

    return {
        "name": name,
        "matched": matched,
        "total": len(tasks),
        "ok": len(mismatches) == 0,
        "mismatches": mismatches,
    }


def run_gate(
    base_url: str,
    model_id: str,
    quick: bool = False,
    stagger_s: float = 0.15,
    timeout_s: int = 240,
) -> dict[str, Any]:
    t0 = time.monotonic()
    results = []
    for sc in build_scenarios(quick=quick):
        r = run_scenario(base_url, model_id, sc, stagger_s=stagger_s, timeout_s=timeout_s)
        results.append(r)
        print(f"  [gate_multisession] {r['name']}: {r['matched']}/{r['total']} ok={r['ok']}", flush=True)
    tot_match = sum(r["matched"] for r in results)
    tot_all = sum(r["total"] for r in results)
    ok = all(r["ok"] for r in results) and tot_all > 0
    return {
        "ok": ok,
        "matched": tot_match,
        "total": tot_all,
        "elapsed_s": round(time.monotonic() - t0, 2),
        "scenarios": results,
    }


def resolve_serve_bin(explicit: str) -> str:
    if explicit and os.path.isfile(explicit):
        return explicit
    for env_k in ("LOOM_SERVE",):
        v = os.environ.get(env_k)
        if v and os.path.isfile(v):
            return v
    for cand in (
        os.path.join(os.path.dirname(sys.executable), "loom-serve"),
        os.path.join(os.environ.get("LOOM_VENV", ""), "bin", "loom-serve"),
    ):
        if cand and os.path.isfile(cand):
            return cand
    return explicit or "loom-serve"


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Multi-session solo-vs-concurrent exactness gate (N=2/4/8, 8k/32k, seeded)")
    ap.add_argument("--pkg", default="", help="Package directory containing model.json")
    ap.add_argument("--base-url", default="", help="Already-running OpenAI-compatible server URL (skips starting loom-serve)")
    ap.add_argument("--model", default="", help="Model id override")
    ap.add_argument("--serve", default="")
    ap.add_argument("--serve-args", default="--workers=8 --pool_backing=elastic")
    ap.add_argument("--quick", action="store_true", help="Shorter 64-tok generations")
    ap.add_argument("--stagger-s", type=float, default=0.15)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--out", default="")
    args = ap.parse_args(argv)

    proc: subprocess.Popen[str] | None = None
    logf = None
    log_path = ""
    try:
        model_id = args.model
        if args.base_url:
            base_url = args.base_url
            model_id = model_id or "Inkling-2-Mini"
        else:
            if not args.pkg:
                sys.stderr.write("gate_multisession: --pkg or --base-url is required\n")
                return 2
            mj_path = os.path.join(args.pkg, "model.json")
            mj = json.load(open(mj_path))
            model_id = model_id or (mj.get("model") or {}).get("id") or "Inkling-2-Mini"
            port = pick_free_port()
            base_url = f"http://127.0.0.1:{port}"
            serve_bin = resolve_serve_bin(args.serve)
            cmd = [serve_bin, f"--model={mj_path}", f"--listen=127.0.0.1:{port}"]
            extra = shlex.split(args.serve_args) if args.serve_args else []
            if not any(a.startswith("--device") for a in extra):
                if sys.platform == "linux":
                    extra.append("--device=amdgpu://?completion_spin_ns=4294967295")
                else:
                    extra.append("--device=amdgpu")
            if not any(a.startswith("--pool_backing") for a in extra):
                extra.append("--pool_backing=elastic")
            if not any(a.startswith("--workers") for a in extra):
                extra.append("--workers=8")
            cmd.extend(extra)
            fd, log_path = tempfile.mkstemp(prefix="gate_multisession_", suffix=".log")
            logf = os.fdopen(fd, "w")
            try:
                proc = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, text=True)
            except OSError as e:
                raise InfraError(f"failed to launch {serve_bin}: {e}") from e
            wait_ready(base_url, proc, log_path=log_path, timeout_s=180)

        try:
            res = run_gate(base_url, model_id, quick=args.quick, stagger_s=args.stagger_s, timeout_s=args.timeout)
        except (urllib.error.URLError, TimeoutError, ConnectionError, OSError) as e:
            raise InfraError(f"HTTP/server error during gate_multisession: {e}\nserver log:\n{read_log_tail(log_path, 600)}") from e

        res["verdict"] = "PASS" if res["ok"] else "FAIL"
        if args.out:
            open(args.out, "w").write(json.dumps(res, indent=2) + "\n")
        print(json.dumps(res), flush=True)
        if not res["ok"]:
            bad = [f"{s['name']}({s['matched']}/{s['total']})" for s in res["scenarios"] if not s["ok"]]
            sys.stderr.write(f"gate_multisession FAIL: solo-vs-concurrent mismatch in {', '.join(bad)}\n")
            return 1
        return 0
    except InfraError as e:
        payload = {"ok": False, "infra_error": True, "verdict": "INFRA_ERROR", "reason": str(e)[:1200]}
        if args.out:
            open(args.out, "w").write(json.dumps(payload, indent=2) + "\n")
        print(json.dumps(payload), flush=True)
        sys.stderr.write(f"gate_multisession INFRA_ERROR: {e}\n")
        return EXIT_INFRA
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


if __name__ == "__main__":
    raise SystemExit(main())
