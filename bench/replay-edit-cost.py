#!/usr/bin/env python3
"""What would the session's large edits have cost with clone_block?

usage: replay-edit-cost.py TRACE_DIR WORKSPACE [--min 3000]

For every `edit` call in the trace whose arguments were at least --min chars, take each
edit's newText and cover it with the longest runs (>= 3 lines) found verbatim in any
version of the same file under WORKSPACE (kit/, kit_before_*/, ...). A run costs a fixed
~250 chars (the clone_block call that copies it); lines outside any run are typed in full.
Replacements also drop their oldText, since replace_range does not need it.

This is an estimate, not a measurement: it assumes the model would have found the right
source block (loom_map and loom_symbol exist to make that cheap), and substitutions inside a
run are counted as typed lines because a differing line breaks the run.
"""
import argparse
import collections
import glob
import json
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "tools"))
from loomtrace import Store, read_events  # noqa: E402

CALL_COST = 250
MIN_RUN = 3


def load_versions(workspace, base, before=None):
    """Versions of `base` under workspace. With `before` (epoch seconds), only snapshot copies
    modified before that moment, and never the live kit/ (it holds the edits' own results)."""
    versions = []
    for p in glob.glob(os.path.join(workspace, "**", base), recursive=True):
        if before is not None:
            rel = os.path.relpath(p, workspace).split(os.sep)[0]
            if rel == "kit" or os.path.getmtime(p) >= before:
                continue
        try:
            versions.append([l.strip() for l in open(p, errors="ignore").read().split("\n")])
        except OSError:
            pass
    return versions


def encode(new_lines, versions):
    index = collections.defaultdict(list)
    for vi, v in enumerate(versions):
        for li, l in enumerate(v):
            if l:
                index[l].append((vi, li))
    i, typed, runs = 0, 0, 0
    n = len(new_lines)
    while i < n:
        best = 0
        for vi, li in index.get(new_lines[i].strip(), [])[:60]:
            v = versions[vi]
            k = 0
            while i + k < n and li + k < len(v) and new_lines[i + k].strip() == v[li + k]:
                k += 1
            best = max(best, k)
        if best >= MIN_RUN:
            runs += 1
            i += best
        else:
            typed += len(new_lines[i]) + 1
            i += 1
    return typed + runs * CALL_COST, runs


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("trace")
    ap.add_argument("workspace")
    ap.add_argument("--min", type=int, default=3000)
    ap.add_argument("--causal", action="store_true",
                    help="only sources that existed before each edit: older snapshots and earlier edits' own new text")
    a = ap.parse_args()
    store = Store(a.trace)
    cache = {}
    rows = []
    typed_before = collections.defaultdict(list)   # basename -> lines the model had already written (causal mode)
    import datetime
    for e in read_events(a.trace, types={"tool_call"}):
        if e.get("name") not in ("edit", "write") or not e.get("artifact"):
            continue
        txt = store.read_artifact(e["artifact"]["sha"])
        if not txt:
            continue
        args = json.loads(txt)
        base = os.path.basename(args.get("path", ""))
        when = datetime.datetime.fromisoformat(e["ts"].replace("Z", "+00:00")).timestamp()
        if a.causal:
            versions = load_versions(a.workspace, base, before=when)
            if typed_before[base]:
                versions.append(list(typed_before[base]))
        else:
            if base not in cache:
                cache[base] = load_versions(a.workspace, base)
            versions = cache[base]
        eds = args.get("edits") or ([{"oldText": "", "newText": args.get("content", "")}] if e["name"] == "write" else [])
        if a.causal:
            for ed in eds:
                typed_before[base].extend(l.strip() for l in ed.get("newText", "").split("\n"))
        if e["name"] != "edit" or (e.get("argChars") or 0) < a.min:
            continue
        if a.causal:
            versions = versions + [[l.strip() for ed in eds for l in ed.get("oldText", "").split("\n")]]
        original = e["argChars"]
        encoded = 0
        for ed in args.get("edits", []):
            new = ed.get("newText", "")
            if len(new) < 400:
                encoded += len(new) + 60
                continue
            c, _ = encode(new.split("\n"), versions)
            encoded += min(c, len(new))
        encoded += 120
        rows.append((original, encoded, base))
    if not rows:
        sys.exit("no large edit calls with stored arguments")
    o = sum(r[0] for r in rows)
    n = sum(r[1] for r in rows)
    print("large edit calls (>= %d chars): %d" % (a.min, len(rows)))
    print("characters generated: %d -> %d  (%.0f%% saved)" % (o, n, 100 * (o - n) / o))
    print("calls over 8 KB: %d -> %d" % (sum(r[0] > 8192 for r in rows), sum(r[1] > 8192 for r in rows)))
    by = collections.defaultdict(lambda: [0, 0, 0])
    for orig, enc, base in rows:
        by[base][0] += 1
        by[base][1] += orig
        by[base][2] += enc
    print("%-28s %5s %10s %10s %7s" % ("file", "calls", "before", "after", "saved"))
    for base, (c, b, e) in sorted(by.items(), key=lambda x: -x[1][1])[:8]:
        print("%-28s %5d %10d %10d %6.0f%%" % (base, c, b, e, 100 * (b - e) / b))


if __name__ == "__main__":
    main()
