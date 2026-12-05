"""A stand-in for loom-benchmark c4_steady.py (card_session tests); FAKE_C4_FAIL=1 fails every run."""
import argparse
import json
import os
import sys
import urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("url")
ap.add_argument("n", type=int)
ap.add_argument("--model")
ap.add_argument("--log")
a = ap.parse_args()
if os.environ.get("FAKE_C4_FAIL"):
    sys.exit(1)
urllib.request.urlopen(a.url + "/v1/status", timeout=5).read()
print(json.dumps({"agg_tps": 150.0, "n": a.n, "model": a.model}))
