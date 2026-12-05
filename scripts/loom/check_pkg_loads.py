#!/usr/bin/env python3
"""Rung 1 of Candidate Evidence Ladder: Prove package LOADS & registers cleanly on gfx1151 (~15-20s).

Catches registration/resource failures that compile-report misses (e.g., AMDGPU/052 768-workitem WG
exceeding VGPR wave occupancy, TARGET/059 xrows_arg bounds, 64G fixed-pool RESOURCE_EXHAUSTED)
BEFORE the candidate ever touches rig3 or DevLab!

Caches verified receipts by programs_sha256 in ~/.cache/loom-harness/devlab/load_verified.json.
"""
import argparse, glob, hashlib, json, os, socket, subprocess, sys, time, requests

DEFAULT_CACHE = os.path.expanduser("~/.cache/loom-harness/devlab/load_verified.json")
DEFAULT_SERVE = os.path.expanduser("~/loom/.venv03/bin/loom-serve")


def programs_sha256(pkg_dir: str) -> str:
    h = hashlib.sha256()
    files = sorted(glob.glob(os.path.join(pkg_dir, "program", "**", "*"), recursive=True))
    for p in files:
        if os.path.isfile(p):
            h.update(os.path.relpath(p, pkg_dir).encode())
            h.update(b"\0")
            with open(p, "rb") as f:
                for chunk in iter(lambda: f.read(1 << 20), b""):
                    h.update(chunk)
    return h.hexdigest()


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def load_cache(path: str) -> dict:
    if os.path.isfile(path):
        try:
            return json.load(open(path))
        except Exception:
            pass
    return {}


def save_cache(path: str, data: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp.{os.getpid()}"
    open(tmp, "w").write(json.dumps(data, indent=2) + "\n")
    os.replace(tmp, path)


def check_load_only(pkg_dir: str, serve_bin: str, timeout_s: int = 120, pool_backing: str = "fixed") -> dict:
    model_json = os.path.join(pkg_dir, "model.json")
    if not os.path.isfile(model_json):
        return {"pass": False, "target": "gfx1151", "method": "local-load-only-boot", "error": f"model.json missing: {model_json}"}

    port = free_port()
    log_path = f"/tmp/loom_loadcheck_{os.getpid()}_{port}.log"
    lf = open(log_path, "w")
    t0 = time.time()
    cmd = [
        serve_bin,
        f"--model={model_json}",
        f"--listen=127.0.0.1:{port}",
        "--workers=4",
        f"--pool_backing={pool_backing}",
    ]
    p = subprocess.Popen(cmd, stdout=lf, stderr=subprocess.STDOUT)
    url = f"http://127.0.0.1:{port}/v1/models"
    try:
        while time.time() - t0 < timeout_s:
            if p.poll() is not None:
                lf.close()
                tail = open(log_path, errors="ignore").read()[-800:]
                return {
                    "pass": False, "target": "gfx1151", "method": "local-load-only-boot",
                    "seconds": round(time.time() - t0, 2),
                    "error": f"loom-serve exited rc={p.returncode}: {tail}",
                }
            try:
                r = requests.get(url, timeout=2)
                if r.status_code == 200:
                    j = r.json()
                    data = j.get("data") or []
                    loom_info = (data[0].get("loom") or {}) if data else {}
                    reg = str(loom_info.get("registration") or "")
                    if reg == "failed" or loom_info.get("error"):
                        err_msg = (loom_info.get("error") or {}).get("message") or json.dumps(loom_info)
                        return {
                            "pass": False, "target": "gfx1151", "method": "local-load-only-boot",
                            "seconds": round(time.time() - t0, 2),
                            "error": f"registration failed: {err_msg[:500]}",
                        }
                    if reg in ("ready", "registered", "loaded", "ok") or (data and not reg):
                        return {
                            "pass": True, "target": "gfx1151", "method": "local-load-only-boot",
                            "seconds": round(time.time() - t0, 2),
                            "registration": reg or "http200",
                        }
            except Exception:
                pass
            time.sleep(0.5)
        return {
            "pass": False, "target": "gfx1151", "method": "local-load-only-boot",
            "seconds": round(time.time() - t0, 2),
            "error": f"registration timeout after {timeout_s}s",
        }
    finally:
        p.terminate()
        try:
            p.wait(timeout=15)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait(timeout=5)
        try:
            lf.close()
        except Exception:
            pass
        try:
            os.unlink(log_path)
        except Exception:
            pass


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("pkg", help="Package directory containing model.json & program/")
    ap.add_argument("--serve", default=DEFAULT_SERVE)
    ap.add_argument("--cache", default=DEFAULT_CACHE)
    ap.add_argument("--timeout", type=int, default=120)
    ap.add_argument("--pool-backing", default="fixed")
    ap.add_argument("--no-cache", action="store_true")
    a = ap.parse_args()

    pkg_dir = os.path.abspath(os.path.expanduser(a.pkg))
    sha = programs_sha256(pkg_dir)
    cache = load_cache(a.cache)
    if not a.no_cache and sha in cache and cache[sha].get("pass") is True:
        rec = dict(cache[sha])
        rec["cached"] = True
        print(json.dumps(rec, indent=2))
        sys.exit(0)

    res = check_load_only(pkg_dir, a.serve, timeout_s=a.timeout, pool_backing=a.pool_backing)
    res["programsSha256"] = sha
    res["pkg"] = pkg_dir
    res["checkedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    cache[sha] = res
    save_cache(a.cache, cache)
    print(json.dumps(res, indent=2))
    sys.exit(0 if res["pass"] else 1)


if __name__ == "__main__":
    main()
