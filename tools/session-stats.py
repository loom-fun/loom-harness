#!/usr/bin/env python3
"""Harness metrics for a pi session JSONL: where generation time and context go.

usage: session-stats.py SESSION.jsonl
"""
import collections
import json
import sys


def main(path):
    rows = [json.loads(l) for l in open(path)]
    res, asst, compactions = {}, [], []
    for o in rows:
        if o.get("type") == "compaction":
            compactions.append(o.get("tokensBefore"))
        m = o.get("message")
        if not m:
            continue
        if m["role"] == "toolResult":
            res[m["toolCallId"]] = m
        elif m["role"] == "assistant":
            asst.append(m)

    out = sum(m["usage"]["output"] for m in asst)
    gen_h = sum(m["durationMs"] for m in asst) / 3.6e6
    big = [m for m in asst if m["usage"]["output"] > 8000]
    print(f"turns {len(asst)}  generation {gen_h:.1f}h  output {out/1e6:.2f}M tok")
    print(f"turns >8k output tokens: {len(big)} = {sum(m['durationMs'] for m in big)/3.6e6:.1f}h, "
          f"{sum(m['usage']['output'] for m in big)/out:.0%} of output")
    ctx = [m["usage"]["input"] + m["usage"]["cacheRead"] for m in asst if m["usage"]["totalTokens"]]
    print(f"context: mean {sum(ctx)//len(ctx)//1000}k  max {max(ctx)//1000}k  "
          f"turns >400k: {sum(c > 400000 for c in ctx)}  compactions at {[(t or 0)//1000 for t in compactions]}k")
    print(f"cost ${sum(m['usage']['cost']['total'] for m in asst):.2f}  "
          f"cacheRead {sum(m['usage']['cacheRead'] for m in asst)/1e6:.0f}M tok")

    chars = collections.Counter()
    stats = collections.defaultdict(lambda: [0, 0, 0, 0])  # n, arg chars, errors, max arg
    for m in asst:
        for c in m["content"]:
            if c["type"] == "thinking":
                chars["thinking"] += len(c["thinking"])
            elif c["type"] == "text":
                chars["text"] += len(c["text"])
            elif c["type"] == "toolCall":
                n = len(json.dumps(c["arguments"]))
                chars["tool-call args"] += n
                s = stats[c["name"]]
                s[0] += 1
                s[1] += n
                s[2] += bool(res.get(c["id"], {}).get("isError"))
                s[3] = max(s[3], n)
    print("generated chars:", dict(chars))
    print(f"{'tool':14}{'n':>6}{'argKB':>8}{'errors':>8}{'maxKB':>8}")
    for name, (n, a, e, mx) in sorted(stats.items(), key=lambda x: -x[1][1]):
        print(f"{name:14}{n:6}{a/1000:8.0f}{e:8}{mx/1000:8.1f}")

    slow = [r["durationMs"] or 0 for r in res.values() if r["toolName"] == "bash"]
    print(f"bash: {len(slow)} calls, {sum(s > 60000 for s in slow)} over 1 min "
          f"= {sum(s for s in slow if s > 60000)/3.6e6:.1f}h waiting")


if __name__ == "__main__":
    main(sys.argv[1])
