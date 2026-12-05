#!/usr/bin/env python3
"""Declarative local gates:full runner (invoked by full_sweep.py --mode dev-min when include_gates_full=true).

Serves `pkg` via serve_run.py, symlinks cached llama.cpp references (`llama_cache`), runs
`LEVEL=full gates.sh`, validates non-empty `gates.json` (zero-check / 0s = HARD FAIL!),
and prints structured JSON verdict.
"""
import argparse, json, os, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--pkg", required=True, help="production package dir")
    ap.add_argument("--gguf", required=True, help="reference GGUF path")
    ap.add_argument("--bench-dir", required=True, help="output directory for gates.json & logs")
    ap.add_argument("--llamacpp-dir", required=True, help="local LLAMACPP_DIR containing llama-server")
    ap.add_argument("--llama-cache", default="", help="existing llama_cache dir to symlink (avoids recompute)")
    ap.add_argument("--gates-sh", required=True, help="path to gates.sh")
    ap.add_argument("--venv", required=True, help="Loom SDK venv dir")
    ap.add_argument("--level", default="full", choices=["dev", "fast", "quick", "full"])
    a = ap.parse_args()

    os.makedirs(a.bench_dir, exist_ok=True)
    if a.llama_cache and os.path.isdir(a.llama_cache):
        dst = os.path.join(a.bench_dir, "llama_cache")
        if os.path.islink(dst) or os.path.exists(dst):
            if os.path.islink(dst): os.unlink(dst)
        if not os.path.exists(dst):
            os.symlink(os.path.abspath(a.llama_cache), dst)

    env = dict(os.environ)
    env["LOOM_VENV"] = os.path.abspath(a.venv)
    env["LLAMACPP_DIR"] = os.path.abspath(a.llamacpp_dir)
    env["LEVEL"] = a.level

    serve_run = os.path.join(HERE, "serve_run.py")
    cmd = [
        sys.executable, serve_run, os.path.abspath(a.pkg),
        "--log", os.path.join(a.bench_dir, "serve_run_gates.log"),
        "--", "bash", os.path.abspath(a.gates_sh),
        os.path.abspath(a.pkg), "@URL@", os.path.abspath(a.gguf), os.path.abspath(a.bench_dir),
    ]
    t0 = time.time()
    r = subprocess.run(cmd, env=env)
    dt = round(time.time() - t0, 1)

    gp = os.path.join(a.bench_dir, "gates.json")
    if not os.path.isfile(gp):
        print(json.dumps({"verdict": "FAIL", "total_seconds": dt, "checks": {}, "error": f"missing {gp} (rc={r.returncode})"}), flush=True)
        sys.exit(1)
    g = json.load(open(gp))
    gates_map = g.get("gates") or {}
    ok = (
        r.returncode == 0
        and str(g.get("verdict", "")).upper() == "PASS"
        and len(gates_map) > 0
        and dt > 0.0
    )
    out = {
        "verdict": "PASS" if ok else "FAIL",
        "level": g.get("level", a.level),
        "total_seconds": dt,
        "checks": {k: bool(v.get("pass")) for k, v in gates_map.items()},
        "gates_json": gp,
    }
    print(json.dumps(out), flush=True)
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
