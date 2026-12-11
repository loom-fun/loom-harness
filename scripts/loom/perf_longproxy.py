#!/usr/bin/env python3
"""Cheap >64k long-context proxy benchmark for loom-distro focus=long / focus=longprefill (Fix 2 / L6).

Wraps `prof/neon_longproxy/bench_longctx.py` + `cost_model.py` (calibrated once on Linux rig3) so
>64k changes (e.g. coop-LDS q1 gated at pos>=65536: +8% at 128k, +42-47% at 512k-1M) are directly
visible to per-trial primary measurement in ~35-55s per arm instead of reading as "not better" on
a <=64k benchmark. Full 256k-1M e2e and L2 agentbench remain milestone-only checks.

Usage:
  perf_longproxy.py PKG [--part decode|prefill|all] [--depths 128k,512k]
                        [--workspace DIR] [--cal PATH] [--with-e2e 32000,64000]
                        [--temperature 1 --seed 42] [--check]
"""
import argparse
import glob
import json
import os
import subprocess
import sys
import tempfile


def validate_proxy_results(proxy_data: dict, depths: list[str], part: str) -> list[str]:
    """Fail-closed validator: every required kernel at every requested depth MUST have ok=True & dev_p50_us > 0.

    Prevents a failed/signature-mismatched kernel (like ink_flash2_far under t239 INK_FAR_SPLITK or t248
    INK_FAR_KV_SLICE) from silently feeding far_ms=0.0 into cost_model.py and reporting a bogus 2639.1 tok/s (+1608%)!
    """
    errs: list[str] = []
    depths_raw = proxy_data.get("depths") or {}
    req_kernels: list[str] = []
    if part in ("decode", "all"):
        req_kernels.extend(["ink_split_q1", "ink_split_q2", "ink_split_q4", "dsp_split_full"])
    if part in ("prefill", "all"):
        req_kernels.append("ink_flash2_far")
    for lbl in depths:
        d = depths_raw.get(lbl)
        if not isinstance(d, dict):
            errs.append(f"depth {lbl} missing from proxy output")
            continue
        for k in req_kernels:
            r = d.get(k)
            if not isinstance(r, dict):
                errs.append(f"{lbl}:{k} missing from proxy output")
                continue
            p50 = r.get("dev_p50_us")
            if not r.get("ok") or not isinstance(p50, (int, float)) or p50 <= 0:
                detail = str(r.get("error") or r.get("stderr") or "ok=False")[:160]
                errs.append(f"{lbl}:{k} failed (ok={r.get('ok')}, dev_p50_us={p50}): {detail}")
    return errs


def extract_flat_metrics(proxy_data: dict, model_data: dict, part: str) -> dict:
    """Extract compact flat numeric metrics (higher-is-better) from bench_longctx + cost_model JSON."""
    out: dict = {}
    by_label = {p.get("depth_label"): p for p in model_data.get("predictions", [])}
    depths_raw = proxy_data.get("depths", {})

    if part in ("decode", "all"):
        for lbl in ("128k", "512k", "1m"):
            p = by_label.get(lbl)
            if p:
                if isinstance(p.get("draft_tps"), (int, float)):
                    out[f"dec{lbl}_proxy_tps"] = round(float(p["draft_tps"]), 2)
                if isinstance(p.get("d0_tps"), (int, float)):
                    out[f"d0_{lbl}_proxy_tps"] = round(float(p["d0_tps"]), 2)
                if lbl == "512k" and isinstance(p.get("c4_agg_tps"), (int, float)):
                    out["c4_512k_proxy_tps"] = round(float(p["c4_agg_tps"]), 2)
        q1_512 = (depths_raw.get("512k") or {}).get("ink_split_q1") or {}
        if isinstance(q1_512.get("bw_gbps"), (int, float)):
            out["q1_512k_gbs"] = round(float(q1_512["bw_gbps"]), 2)

    if part in ("prefill", "all"):
        for lbl in ("128k", "512k", "1m"):
            p = by_label.get(lbl)
            if p and isinstance(p.get("pf4k_chunk_tps"), (int, float)):
                out[f"pf{lbl}_proxy_tps"] = round(float(p["pf4k_chunk_tps"]), 1)
            far = (depths_raw.get(lbl) or {}).get("ink_flash2_far") or {}
            if isinstance(far.get("tflops"), (int, float)):
                out[f"far_{lbl}_tflops"] = round(float(far["tflops"]), 2)

    return out


def find_workspace(pkg: str, explicit: str | None) -> str:
    if explicit:
        return os.path.abspath(explicit)
    p = os.path.abspath(pkg)
    cur = p
    for _ in range(6):
        if os.path.isfile(os.path.join(cur, "prof", "neon_longproxy", "bench_longctx.py")):
            return cur
        nxt = os.path.dirname(cur)
        if nxt == cur:
            break
        cur = nxt
    return os.getcwd()


def main() -> int:
    ap = argparse.ArgumentParser(description="Cheap >64k long-context proxy benchmark (Fix 2 / L6).")
    ap.add_argument("pkg", help="Path to built package directory containing program/llm.loom")
    ap.add_argument("--part", choices=["decode", "prefill", "all"], default="decode")
    ap.add_argument("--depths", default="128k,512k", help="Comma-separated proxy depths (default: 128k,512k)")
    ap.add_argument("--workspace", default=None, help="Workspace directory containing prof/neon_longproxy/")
    ap.add_argument("--cal", default=None, help="Path to calibrated e2e JSON (default: the one data/<box>/*_e2e_cal_128k.json under the long-proxy dir)")
    ap.add_argument("--with-e2e", default=None, help="Optional perf_decode.py --context list to merge (e.g. 32000,64000)")
    ap.add_argument("--with-incprefill", action="store_true", help="Also run perf_incprefill.py (S={32,128,1024} on cached 32k & 128k) and merge inc* metrics")
    ap.add_argument("--inc-depths", default="32k,128k", help="Depths for --with-incprefill (default: 32k,128k)")
    ap.add_argument("--inc-reps", type=int, default=2, help="Reps per (depth,span) for --with-incprefill (default: 2)")
    ap.add_argument("--temperature", type=float, default=1.0)
    ap.add_argument("--seed", type=int, default=42)
    ap.add_argument("--timeout", type=int, default=240)
    ap.add_argument("--check", action="store_true", help="Verify scripts, package and calibration files without running GPU")
    args = ap.parse_args()

    ws = find_workspace(args.pkg, args.workspace)
    lp_dir = os.path.join(ws, "prof", "neon_longproxy")
    bench_py = os.path.join(lp_dir, "bench_longctx.py")
    model_py = os.path.join(lp_dir, "cost_model.py")
    cal_path = args.cal or next(iter(sorted(glob.glob(os.path.join(lp_dir, "data", "*", "*_e2e_cal_128k.json")))), os.path.join(lp_dir, "data", "<box>", "e2e_cal_128k.json"))
    llm_path = os.path.join(os.path.abspath(args.pkg), "program", "llm.loom")
    perf_decode_py = os.path.join(os.path.dirname(os.path.abspath(__file__)), "perf_decode.py")

    missing = [p for p in (bench_py, model_py, cal_path, llm_path) if not os.path.isfile(p)]
    if missing:
        sys.stderr.write(f"perf_longproxy missing required file(s): {', '.join(missing)}\n")
        return 1

    if args.check:
        if args.with_e2e:
            rc = subprocess.run(
                [sys.executable, perf_decode_py, args.pkg, "--context", args.with_e2e,
                 "--temperature", str(args.temperature), "--seed", str(args.seed), "--check"],
                capture_output=True, text=True,
            )
            if rc.returncode != 0:
                sys.stderr.write(rc.stderr or rc.stdout)
                return rc.returncode
        print(json.dumps({"check": "ok", "part": args.part, "depths": args.depths, "cal": cal_path, "with_e2e": args.with_e2e}))
        return 0

    merged: dict = {}
    if args.with_e2e:
        rc = subprocess.run(
            [sys.executable, perf_decode_py, args.pkg, "--context", args.with_e2e,
             "--temperature", str(args.temperature), "--seed", str(args.seed)],
            capture_output=True, text=True,
        )
        if rc.returncode != 0:
            sys.stderr.write(rc.stderr or rc.stdout)
            return rc.returncode
        jlines = [ln.strip() for ln in rc.stdout.splitlines() if ln.strip().startswith("{") and ln.strip().endswith("}")]
        if not jlines:
            sys.stderr.write(f"perf_decode produced no json: {rc.stdout[-300:]}\n")
            return 1
        merged.update(json.loads(jlines[-1]))

    with tempfile.TemporaryDirectory(prefix="loom_longproxy_") as td:
        proxy_json = os.path.join(td, "proxy.json")
        model_json = os.path.join(td, "model.json")
        cmd = [
            sys.executable, bench_py,
            "--pkg", os.path.abspath(args.pkg),
            "--depths", args.depths,
            "--page-map", "shuffled",
            "--skip-fixed",
            "--no-win-tdr-cap",
            "--timeout", str(args.timeout),
            "--out", proxy_json,
        ]
        if args.part == "decode":
            cmd.append("--skip-far")
        else:
            cmd.extend(["--far-tokens", "4096"])

        r1 = subprocess.run(cmd, capture_output=True, text=True)
        if r1.returncode != 0:
            sys.stderr.write((r1.stderr or r1.stdout)[-1200:] + "\n")
            return r1.returncode

        proxy_data = json.load(open(proxy_json))
        depth_list = [d.strip() for d in args.depths.split(",") if d.strip()]
        val_errs = validate_proxy_results(proxy_data, depth_list, args.part)
        if val_errs:
            sys.stderr.write(
                "perf_longproxy FAIL-CLOSED: refusing to run cost_model on failed proxy kernel(s) "
                "(would produce bogus 0ms speed): " + "; ".join(val_errs) + "\n"
            )
            return 1

        r2 = subprocess.run(
            [sys.executable, model_py, "--proxy", proxy_json, "--e2e-cal", cal_path, "--out", model_json],
            capture_output=True, text=True,
        )
        if r2.returncode != 0:
            sys.stderr.write((r2.stderr or r2.stdout)[-1200:] + "\n")
            return r2.returncode

        model_data = json.load(open(model_json))
        merged.update(extract_flat_metrics(proxy_data, model_data, args.part))

    if args.with_incprefill:
        inc_py = os.path.join(os.path.dirname(os.path.abspath(__file__)), "perf_incprefill.py")
        ri = subprocess.run(
            [sys.executable, inc_py, os.path.abspath(args.pkg), "--depths", args.inc_depths, "--reps", str(args.inc_reps)],
            capture_output=True, text=True,
        )
        if ri.returncode != 0:
            sys.stderr.write((ri.stderr or ri.stdout)[-1200:] + "\n")
            return ri.returncode
        inc_lines = [ln.strip() for ln in ri.stdout.splitlines() if ln.strip().startswith("{") and ln.strip().endswith("}")]
        if not inc_lines:
            sys.stderr.write(f"perf_longproxy: perf_incprefill produced no JSON: {ri.stdout[-400:]}\n")
            return 1
        merged.update(json.loads(inc_lines[-1]))

    print(json.dumps(merged))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
