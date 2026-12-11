#!/usr/bin/env python3
"""loom_submit gate adapter for qwen4 (docs/submit.md): runs one gate and prints its contract line
    LOOM_GATE {"name":"full50","pass":true,"detail":"282/282 ..."}

Gates:
  full50     scripts/gate_hybrid_routing.py --mode full --fuzz-seeds 50 (cross-config matrix, bitwise logit probe,
             5x determinism) on the candidate package; pass = the report's overall_pass.
  check_pkg  scripts/check_pkg.py on the candidate package (compile, VGPR and spill checks); pass = exit 0.
  report     print the line for an existing full50 report (--report FILE) without running anything.

Exit 0 when the gate passes, 1 when it fails (the line says why). No LOOM_GATE line means the gate crashed (the harness then runs it on the champion to tell infra from the change).
"""

import argparse
import json
import os
import subprocess
import sys


def gate_line(name, ok, detail):
    return "LOOM_GATE " + json.dumps({"name": name, "pass": bool(ok), "detail": detail}, separators=(",", ":"))


def full50_detail(report):
    """'282/282 checks; failed: case9_...' from a gate_hybrid_routing report: the cases' pass/total summed."""
    passed = total = 0
    failed = []
    for k, v in report.items():
        if not isinstance(v, dict):
            continue
        if isinstance(v.get("pass"), int) and isinstance(v.get("total"), int) and not isinstance(v.get("pass"), bool):
            passed += v["pass"]
            total += v["total"]
        if v.get("ok") is False and not v.get("skipped"):
            failed.append(k)
    parts = [f"{passed}/{total} checks" if total else "no counted checks"]
    if report.get("ref_parity_ok") is False:
        parts.append("reference parity failed")
    if failed:
        parts.append("failed: " + ", ".join(failed))
    return "; ".join(parts)


def report_line(name, path):
    with open(path, encoding="utf-8") as f:
        report = json.load(f)
    return gate_line(name, report.get("overall_pass") is True, full50_detail(report))


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("gate", choices=["full50", "check_pkg", "report"])
    ap.add_argument("--name", help="the gate's name in the LOOM_GATE line (default: the gate)")
    ap.add_argument("--pkg", help="the candidate's staged dir or package dir")
    ap.add_argument("--scripts", help="the dir holding gate_hybrid_routing.py / check_pkg.py (the champion's scripts/)")
    ap.add_argument("--python", default=sys.executable)
    ap.add_argument("--loom-serve", default="loom-serve")
    ap.add_argument("--venv", default="")
    ap.add_argument("--preset", default="vision-mtp-128k")
    ap.add_argument("--pool-backing", default="fixed")
    ap.add_argument("--port", type=int, default=27497)
    ap.add_argument("--probe-script", default="", help="patch_logit_probe.py for the full-vocabulary logit probe")
    ap.add_argument("--out", help="work dir for the gate's files")
    ap.add_argument("--report", help="report: an existing full50 report JSON")
    a = ap.parse_args(argv)
    name = a.name or a.gate

    if a.gate == "report":
        line = report_line(name, a.report)
        print(line, flush=True)
        return 0 if '"pass":true' in line else 1
    pkg = os.path.join(a.pkg, "pkg") if os.path.isdir(os.path.join(a.pkg, "pkg")) else a.pkg
    if a.gate == "check_pkg":
        cmd = [a.python, os.path.join(a.scripts, "check_pkg.py"), pkg] + (["--venv", a.venv] if a.venv else [])
        r = subprocess.run(cmd, capture_output=True, text=True)
        sys.stdout.write(r.stdout[-4000:])
        sys.stdout.write(r.stderr[-2000:])
        last = (r.stdout.strip().splitlines() or [""])[-1][:200]
        print(gate_line(name, r.returncode == 0, f"exit {r.returncode}: {last}"), flush=True)
        return 0 if r.returncode == 0 else 1
    os.makedirs(a.out, exist_ok=True)
    report = os.path.join(a.out, f"{name}_report.json")
    if os.path.exists(report):
        os.remove(report)
    cmd = [a.python, "-u", os.path.join(a.scripts, "gate_hybrid_routing.py"), "--pkg", pkg, "--loom-serve", a.loom_serve,
           "--preset", a.preset, "--port", str(a.port), "--pool-backing", a.pool_backing, "--mode", "full", "--fuzz-seeds", "50",
           "--work-dir", os.path.join(a.out, f"{name}_work"), "--out", report]
    if a.probe_script:
        cmd += ["--probe-script", a.probe_script]
    r = subprocess.run(cmd)
    if not os.path.exists(report):
        # A crash, not a verdict: no LOOM_GATE line.
        print(f"gate {name}: gate_hybrid_routing.py exited {r.returncode} without a report", flush=True)
        return r.returncode or 1
    line = report_line(name, report)
    print(line, flush=True)
    return 0 if '"pass":true' in line else 1


if __name__ == "__main__":
    sys.exit(main())
