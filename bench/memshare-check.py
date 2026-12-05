#!/usr/bin/env python3
"""Does an agent server really give its weights back when idle, and how costly is coming back?

TIER 2: run this on a dedicated test machine, never on a machine where an optimization run is
in progress. It only talks HTTP to a server that is ALREADY RUNNING with --parameter_idle_ms set,
and reads /proc/meminfo; it starts and stops nothing.

usage: memshare-check.py URL MODEL [--idle-wait 30] [--prompt-tokens 20000]

Measures, in order:
  1. a long request (cold or warm weights): latency, MemAvailable after it
  2. an idle wait longer than parameter_idle_ms: MemAvailable after, i.e. how much came back
  3. the same request again: latency (weight reload + whether the prefix cache still hits)
Verdict fields: freed_gib (should be roughly the weights size), reload_penalty_s (request 3 minus
request 1 when the first was already warm), prefix_cache_hit (request 3 much faster than a cold
prefill of the same length).
"""
import argparse
import json
import time
import urllib.request


def mem_available_gib():
    with open("/proc/meminfo") as f:
        for line in f:
            if line.startswith("MemAvailable:"):
                return int(line.split()[1]) / 2**20
    return None


def ask(url, model, text, max_tokens=8):
    body = json.dumps({"model": model, "messages": [{"role": "user", "content": text}], "max_tokens": max_tokens, "stream": False}).encode()
    req = urllib.request.Request(url.rstrip("/") + "/v1/chat/completions", data=body, headers={"content-type": "application/json"})
    t = time.time()
    with urllib.request.urlopen(req, timeout=3600) as r:
        r.read()
    return time.time() - t


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("url")
    ap.add_argument("model")
    ap.add_argument("--idle-wait", type=float, default=30)
    ap.add_argument("--prompt-tokens", type=int, default=20000)
    a = ap.parse_args()
    text = ("The quick brown fox jumps over the lazy dog. " * (a.prompt_tokens // 10)) + "\nSay OK."
    out = {"mem_before_gib": mem_available_gib()}
    out["request1_s"] = ask(a.url, a.model, text)
    out["mem_after_request1_gib"] = mem_available_gib()
    time.sleep(a.idle_wait)
    out["mem_after_idle_gib"] = mem_available_gib()
    out["freed_gib"] = round(out["mem_after_idle_gib"] - out["mem_after_request1_gib"], 2)
    out["request3_s"] = ask(a.url, a.model, text)
    out["reload_penalty_s"] = round(out["request3_s"] - out["request1_s"], 2)
    out["prefix_cache_hit"] = out["request3_s"] < 0.5 * out["request1_s"]
    print(json.dumps(out, indent=1))


if __name__ == "__main__":
    main()
