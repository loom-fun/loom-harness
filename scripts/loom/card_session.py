#!/usr/bin/env python3
"""Card performance sessions shaped like a DevLab devlab-perf job, on the machine it runs on (a box, through box-exec).

usage: card_session.py PKG OUT --scripts LOOM_BENCHMARK_SCRIPTS [--sessions 1] [--first 1] [--perf-runs 3] [--c4-runs 6]
                       [--serve-args "--pool_backing=fixed --parameter_mode=preload"] [--label card]

Per cold session (a fresh loom-serve with the card's Quick start flags):
  perf.py URL LABEL --kind loom --model ID --no-campaign --log OUT/perf_loom.jsonl, then the same with --long
      (--perf-runs times; perf.py measures one set per call: decode, prefill 1k/2k, decode_2k and decode_code, or with --long prefill
      8k/16k/32k and decode_32k; greedy, nonce'd real-text documents, as the card's DevLab rows)
  c4_steady.py URL 4 --model ID --log ... >> OUT/c4.jsonl                                   (--c4-runs times: streams4)
then a {"session_end": ID} line in both files: make_info.py perf --loom-jsonl OUT/perf_loom.jsonl --c4-loom OUT/c4.jsonl
splits the rows into sessions there (devlab_perf.sh's markers). OUT/env.json records the machine and OUT/session-N.log
what happened. One session per call is one GPU block (--sessions 1 --first N; the caller holds the GPU lock).
"""
import argparse
import json
import os
import platform
import subprocess
import sys
import time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import Server, model_id  # noqa: E402


def sh(cmd):
    try:
        return subprocess.run(cmd, shell=True, capture_output=True, text=True, timeout=20).stdout.strip()
    except Exception:  # noqa: BLE001
        return ""


def env_record(box):
    rd = lambda p: open(p).read().strip() if os.path.exists(p) else None  # noqa: E731
    return {
        "box": box,
        "product": rd("/sys/class/dmi/id/product_name"),
        "cpu": sh("lscpu | sed -n 's/^Model name:[[:space:]]*//p'"),
        "os": sh("lsb_release -ds 2>/dev/null").strip('"'),
        "kernel": platform.release(),
        "firmware": " ".join(filter(None, [rd("/sys/class/dmi/id/bios_vendor"), rd("/sys/class/dmi/id/bios_version"), rd("/sys/class/dmi/id/bios_date")])),
        "power_profile": sh("powerprofilesctl get 2>/dev/null") or None,
        "ram_gib": round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30),
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("pkg")
    ap.add_argument("out")
    ap.add_argument("--scripts", required=True, help="the loom-benchmark skill's scripts directory (perf.py, c4_steady.py)")
    ap.add_argument("--sessions", type=int, default=1)
    ap.add_argument("--first", type=int, default=1)
    ap.add_argument("--perf-runs", type=int, default=3)
    ap.add_argument("--c4-runs", type=int, default=6)
    ap.add_argument("--serve-args", default="--pool_backing=fixed --parameter_mode=preload")
    ap.add_argument("--label", default="card")
    ap.add_argument("--box", default=platform.node())
    ap.add_argument("--venv", default=None)
    a = ap.parse_args()
    os.makedirs(a.out, exist_ok=True)
    mid = model_id(a.pkg)
    perf_log = os.path.join(a.out, "perf_loom.jsonl")
    c4_log = os.path.join(a.out, "c4.jsonl")
    json.dump(env_record(a.box), open(os.path.join(a.out, "env.json"), "w"), indent=1)
    env = {**os.environ, "PYTHONPATH": a.scripts + os.pathsep + os.environ.get("PYTHONPATH", "")}
    # The server's own flags are the card's (Quick start); loomserve's defaults are replaced, not added to.
    os.environ["LOOM_SERVE_ARGS"] = a.serve_args
    failed = 0
    for n in range(a.first, a.first + a.sessions):
        sid = f"{a.label}-s{n}"
        logf = open(os.path.join(a.out, f"session-{n}.log"), "a")
        log = lambda *x: (print(f"[{time.strftime('%H:%M:%S')}] {sid}", *x, flush=True), logf.write(f"[{time.strftime('%H:%M:%S')}] {' '.join(map(str, x))}\n"), logf.flush())  # noqa: E731
        t0 = time.time()
        with Server(a.pkg, os.path.join(a.out, f"serve-{n}.log"), venv=a.venv) as srv:
            log(f"server ready ({srv.url}, {round(time.time() - t0)} s), model {mid}")
            for i in range(a.perf_runs):
                for part, flags in (("short", []), ("long", ["--long"])):
                    tmp = os.path.join(a.out, f".perf-{n}-{i}-{part}.jsonl")
                    r = subprocess.run([sys.executable, os.path.join(a.scripts, "perf.py"), srv.url, f"{sid}-r{i}", "--kind", "loom", "--model", mid, *flags, "--no-campaign", "--log", tmp],
                                       cwd=a.scripts, env=env, capture_output=True, text=True, timeout=3600)
                    if r.returncode != 0 or not os.path.exists(tmp):
                        failed += 1
                        log(f"perf run {i} {part} failed (exit {r.returncode}): {(r.stderr or r.stdout)[-400:]}")
                        continue
                    rows = [json.loads(x) for x in open(tmp) if x.strip()]
                    os.remove(tmp)
                    with open(perf_log, "a") as f:
                        for row in rows:
                            f.write(json.dumps({**row, "session_id": sid}) + "\n")
                    last = rows[-1] if rows else {}
                    keys = ("decode_tps", "decode_tps_2k", "decode_tps_code", "prefill") if part == "short" else ("decode_tps_32k", "prefill_long")
                    log(f"perf run {i} {part}: " + ", ".join(f"{k} {last.get(k) if not isinstance(last.get(k), list) else [x.get('prefill_tps') for x in last[k]]}" for k in keys))
            with open(perf_log, "a") as f:
                f.write(json.dumps({"session_end": sid, "session_id": sid}) + "\n")
            done = 0
            for i in range(a.c4_runs):
                r = subprocess.run([sys.executable, os.path.join(a.scripts, "c4_steady.py"), srv.url, "4", "--model", mid, "--log", os.path.join(a.out, ".c4_perf_log.jsonl")],
                                   cwd=a.scripts, env=env, capture_output=True, text=True, timeout=3600)
                line = r.stdout.strip().splitlines()[-1] if r.stdout.strip() else ""
                if r.returncode != 0 or not line.startswith("{"):
                    failed += 1
                    log(f"c4 run {i} failed (exit {r.returncode}): {(r.stderr or r.stdout)[-400:]}")
                    continue
                with open(c4_log, "a") as f:
                    f.write(json.dumps({**json.loads(line), "session_id": sid}) + "\n")
                done += 1
                log(f"c4 run {i}: {json.loads(line).get('agg_tps')} tok/s")
            with open(c4_log, "a") as f:
                f.write(json.dumps({"session_end": sid, "session_id": sid, "runs": done}) + "\n")
        log(f"session done in {round(time.time() - t0)} s")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
