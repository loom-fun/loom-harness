#!/usr/bin/env python3
"""Replay a real session's context growth under the smart-compaction policy.

usage: compaction-sim.py TRACE_DIR [--soft 200000] [--hard 350000] [--base 50000]

Uses the per-turn context growth the session actually had (compaction drops are
skipped), and the tool names of each turn to decide boundaries, as the policy
does. It is an estimate: a model reading less after compaction would shrink
growth further, and the checkpoint turns cost a little. `--base` is the context
right after a compaction (system prompt + kept tail + summary).
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
from loomtrace import read_events  # noqa: E402

EDIT = {"edit", "write", "clone_block", "replace_range"}
BOUNDARY = {"loom_try", "loom_note", "loom_finish", "loom_status", "loom_revert"}


def boundary(recent):
    if recent and set(recent[-1]) & BOUNDARY:
        return True
    return not any(t in EDIT for turn in recent[-2:] for t in turn)


def simulate(turns, soft, hard, base, min_turns=25, checkpoint_turns=3, checkpoint_cost=6000):
    ctx = base
    prev = None
    compactions = 0
    since = 10**9
    tokens = 0
    series = []
    recent = []
    pending = 0
    for t in turns:
        actual = t["ctxTokens"]
        if prev is not None and actual >= prev:
            ctx += min(actual - prev, 60000)  # a normal turn's growth
        prev = actual
        recent.append(t["tools"])
        recent[:] = recent[-4:]
        since += 1
        tokens += ctx
        series.append(ctx)
        if pending:
            pending -= 1
            ctx += checkpoint_cost / checkpoint_turns
            if pending == 0:
                ctx = base
                compactions += 1
                since = 0
            continue
        if since < min_turns:
            continue
        if ctx >= hard or (ctx >= soft and boundary(recent)):
            pending = checkpoint_turns
    return compactions, sum(series) / len(series), max(series), tokens


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("dir")
    ap.add_argument("--soft", type=int, default=200000)
    ap.add_argument("--hard", type=int, default=350000)
    ap.add_argument("--base", type=int, default=50000)
    a = ap.parse_args()
    evs = read_events(a.dir, types={"turn"})
    turns = [{"ctxTokens": e["ctxTokens"], "tools": [c["name"] for c in e.get("toolCalls", [])]} for e in evs if e.get("ctxTokens")]
    if not turns:
        sys.exit("no turns")
    actual_mean = sum(t["ctxTokens"] for t in turns) / len(turns)
    actual_tokens = sum(t["ctxTokens"] for t in turns)
    comps = len(read_events(a.dir, types={"compaction"}))
    print("%-22s %12s %10s %10s %14s" % ("", "compactions", "mean ctx", "max ctx", "token volume"))
    print("%-22s %12d %9dk %9dk %13.0fM" % ("actual session", comps, actual_mean / 1000, max(t["ctxTokens"] for t in turns) / 1000, actual_tokens / 1e6))
    for soft, hard in [(a.soft, a.hard), (150000, 250000), (100000, 200000)]:
        c, mean, mx, tok = simulate(turns, soft, hard, a.base)
        print("%-22s %12d %9dk %9dk %13.0fM   (%.0f%% of actual volume)" % ("soft %dk / hard %dk" % (soft // 1000, hard // 1000), c, mean / 1000, mx / 1000, tok / 1e6, 100 * tok / actual_tokens))


if __name__ == "__main__":
    main()
