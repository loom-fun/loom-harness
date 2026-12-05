#!/usr/bin/env python3
"""Where a pi session's tokens went: cost by component, cache misses after idle gaps, and which tool traffic is
re-sent the most (a result costs its size times every later request until the next compaction).

    python3 tools/token-cost.py SESSION.jsonl [--cap 8000]

Token counts for tool traffic are characters/4. Costs are pi's, so they are only as good as the prices in
~/.pi/agent/models.json (a cacheRead price of 0 hides the cost of cached input).
"""

import argparse
import collections
import datetime
import json
import re

TTL_S = 300
KINDS = [
    ("bench", r"bench|perf_|tok/s|c4_steady|loom-benchmark|throughput"),
    ("gate/test", r"gate|consistency|spec_check|golden|compare\.py|loom-test|pytest"),
    ("profile/isa", r"profile|hal_stats|device_profiling|compile-report|isa|roofline"),
    ("build", r"build\.py|loom-compile|gen_\w+\.py|make "),
    ("server", r"loom-serve|curl .*:\d+"),
    ("search", r"^\s*(grep|rg|find|ls|sed -n|head|tail|cat|wc)\b"),
    ("git", r"^\s*git "),
]


def kind(cmd):
    for k, p in KINDS:
        if re.search(p, cmd, re.I | re.M):
            return k
    return "other"


def ts(s):
    return datetime.datetime.fromisoformat(s.replace("Z", "+00:00"))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("session")
    ap.add_argument("--cap", type=int, default=8000, help="estimate the saving of capping tool results at this many chars")
    a = ap.parse_args()

    models = collections.defaultdict(collections.Counter)
    events = []  # ("call",) | ("comp",) | ("res"|"arg", label, chars)
    names = {}
    prev = None
    gap = collections.Counter()
    ctx = []
    for line in open(a.session):
        r = json.loads(line)
        if r.get("type") == "compaction":
            events.append(("comp",))
            continue
        m = r.get("message") or {}
        if m.get("role") == "assistant" and m.get("usage"):
            u, c, k = m["usage"], m["usage"].get("cost", {}), m.get("model")
            mc = models[k]
            mc["calls"] += 1
            for x in ("input", "output", "cacheRead", "cacheWrite"):
                mc[x] += u.get(x, 0) or 0
                mc["$" + x] += c.get(x, 0) or 0
            t = ts(r["timestamp"])
            g = (t - prev).total_seconds() if prev else 0
            prev = t
            b = "after gap > 5 min" if g > TTL_S else "after gap <= 5 min"
            gap[b + " calls"] += 1
            gap[b + " uncached input"] += u.get("input", 0) or 0
            ctx.append((u.get("input", 0) or 0) + (u.get("cacheRead", 0) or 0) + (u.get("cacheWrite", 0) or 0))
            events.append(("call",))
            for blk in m.get("content", []):
                if blk.get("type") == "toolCall":
                    args = blk.get("arguments", {})
                    names[blk.get("id")] = (blk.get("name"), args.get("command", "") if blk.get("name") == "bash" else "")
                    events.append(("arg", "args:" + str(blk.get("name")), len(json.dumps(args))))
        elif m.get("role") == "toolResult":
            s = sum(len(x.get("text", "")) for x in m.get("content", []) if x.get("type") == "text")
            name, cmd = names.get(m.get("toolCallId"), (m.get("toolName"), ""))
            label = f"bash:{kind(cmd)}" if name == "bash" else f"result:{name}"
            events.append(("res", label, s))

    print(f"== {a.session}")
    for k, c in models.items():
        cost = sum(v for x, v in c.items() if x.startswith("$"))
        print(f"{k}: {c['calls']} calls; input {c['input']/1e6:.1f}M, cacheRead {c['cacheRead']/1e6:.1f}M, "
              f"cacheWrite {c['cacheWrite']/1e6:.2f}M, output {c['output']/1e6:.2f}M; ${cost:.2f} "
              f"(input ${c['$input']:.2f}, cacheRead ${c['$cacheRead']:.2f}, cacheWrite ${c['$cacheWrite']:.2f}, output ${c['$output']:.2f})")
    ctx.sort()
    if ctx:
        print(f"context per request: median {ctx[len(ctx)//2]/1e3:.0f}k, p90 {ctx[int(.9*len(ctx))]/1e3:.0f}k, max {ctx[-1]/1e3:.0f}k; "
              f"compactions {sum(e[0] == 'comp' for e in events)}")
    unc = gap["after gap > 5 min uncached input"] + gap["after gap <= 5 min uncached input"]
    if unc:
        print(f"idle gaps > 5 min: {gap['after gap > 5 min calls']} of {sum(v for k, v in gap.items() if k.endswith('calls'))} requests "
              f"caused {100*gap['after gap > 5 min uncached input']/unc:.0f}% of uncached input")

    amp = collections.Counter()
    capsave = 0.0
    capby = collections.Counter()
    total_in = sum(ctx)
    for i, e in enumerate(events):
        if e[0] not in ("res", "arg"):
            continue
        later = 0
        for e2 in events[i + 1:]:
            if e2[0] == "comp":
                break
            later += e2[0] == "call"
        amp[e[1]] += e[2] / 4 * later
        if e[0] == "res" and e[2] > a.cap:
            capsave += (e[2] - a.cap) / 4 * later
            capby[e[1].split(":")[0] if e[1].startswith("bash:") else e[1]] += (e[2] - a.cap) / 4 * later
    tot = sum(amp.values()) or 1
    print(f"tool traffic re-sent: {tot/1e6:.0f}M tokens")
    for k, v in amp.most_common(14):
        print(f"  {k:22} {v/1e6:7.1f}M ({100*v/tot:4.1f}%)")
    if total_in:
        print(f"capping results at {a.cap} chars would save at most {capsave/1e6:.0f}M of {total_in/1e6:.0f}M input tokens "
              f"({100*capsave/total_in:.0f}%), before any re-reads it causes: "
              + ", ".join(f"{k} {100*v/total_in:.1f}%" for k, v in capby.most_common(4)))


if __name__ == "__main__":
    main()
