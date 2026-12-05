"""A stand-in for loom-benchmark perf.py (card_session tests): checks the server answers, logs one perf row."""
import argparse
import json
import urllib.request

ap = argparse.ArgumentParser()
ap.add_argument("url")
ap.add_argument("label")
ap.add_argument("--kind")
ap.add_argument("--model")
ap.add_argument("--long", action="store_true")
ap.add_argument("--no-campaign", action="store_true")
ap.add_argument("--log")
a = ap.parse_args()
urllib.request.urlopen(a.url + "/v1/status", timeout=5).read()
row = {"label": a.label, "kind": a.kind, "model": a.model, "long": a.long, "decode_tps": 80.0, "decode_tps_2k": 78.0, "decode_tps_32k": 60.0 if a.long else None}
open(a.log, "a").write(json.dumps(row) + "\n")
print(json.dumps(row))
