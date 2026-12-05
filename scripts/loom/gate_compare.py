#!/usr/bin/env python3
"""Correctness gate for one package: greedy generations against the llama.cpp golden recordings.

usage: gate_compare.py PKG GOLDEN.json [--kit DIR] [--out FILE]

Starts its own server, runs loom-benchmark's compare.py (near-tie aware: a divergence counts only when the golden's
log-prob gap is large), stops that server, prints compare.py's JSON summary as the last line, and exits 1 unless the
verdict is PASS. --kit is the chat-template kit the package was built with (the frozen {src}/kit for a trial), passed
to compare.py as LOOM_KIT.
"""
import argparse
import json
import os
import subprocess
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomserve import Server, skills_scripts  # noqa: E402

ap = argparse.ArgumentParser()
ap.add_argument("pkg")
ap.add_argument("golden")
ap.add_argument("--kit", default=None)
ap.add_argument("--out", default=None)
a = ap.parse_args()
scripts = skills_scripts()
pkg = os.path.abspath(a.pkg)
out = a.out or pkg + ".compare.json"
env = dict(os.environ)
if a.kit:
    env["LOOM_KIT"] = os.path.abspath(a.kit)

with Server(pkg, pkg + ".gate.log") as s:
    r = subprocess.run([sys.executable, os.path.join(scripts, "compare.py"), pkg, os.path.abspath(a.golden), "--url", s.url, "--out", out],
                       capture_output=True, text=True, env=env, timeout=3600)
summary = None
for line in reversed(r.stdout.strip().splitlines()):
    if line.startswith("{"):
        try:
            summary = json.loads(line)
            break
        except ValueError:
            pass
if summary is None:
    sys.stderr.write(r.stdout[-2000:] + r.stderr[-2000:])
    print(json.dumps({"verdict": "ERROR", "detail": "compare.py printed no summary"}))
    sys.exit(1)
print(json.dumps(summary))
sys.exit(0 if str(summary.get("verdict", "")).upper() == "PASS" else 1)
