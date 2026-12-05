#!/usr/bin/env python3
"""Query the loom-distro trace store, and import pi session files into it.

usage: trace.py [--dir DIR] COMMAND ...
  import SESSION.jsonl [--force]   convert a pi session file into trace events
  summary [--session ID]           turns, generation time, context, cost, tools, compactions
  tools                            per-tool call counts, argument sizes, errors
  stages                           per-stage duration and failure rate (harness trials)
  slow [N]                         the N slowest tool results
  rereads [N]                      after each compaction, how many of the next N calls touched files already seen
  grep TEXT                        events whose JSON contains TEXT
  artifact SHA                     print a stored artifact
  export OUT.tar.gz                bundle events and referenced artifacts (already redacted)
"""
import argparse
import collections
import io
import json
import os
import re
import statistics
import sys
import tarfile

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from loomtrace import Store, read_events  # noqa: E402


def cmd_import(a):
    store = Store(a.dir)
    marker = None
    with open(a.file) as f:
        rows = [json.loads(l) for l in f if l.strip()]
    sid = next((r["id"] for r in rows if r.get("type") == "session"), os.path.basename(a.file))
    marker = os.path.join(a.dir, "imported-%s.json" % sid)
    if os.path.exists(marker) and not a.force:
        print("already imported: %s (use --force to import again)" % sid)
        return 0
    n = 0

    def emit(ts, t, **kw):
        nonlocal n
        store.emit(sid, ts, t, imported=True, **kw)
        n += 1

    for o in rows:
        t = o.get("type")
        ts = o.get("timestamp") or "1970-01-01T00:00:00.000Z"
        if isinstance(ts, (int, float)):
            continue
        if t == "session":
            emit(ts, "session_start", cwd=o.get("cwd"), sessionFile=os.path.abspath(a.file), reason="imported")
        elif t == "model_change":
            emit(ts, "model_change", model="%s/%s" % (o.get("provider"), o.get("modelId")))
        elif t == "thinking_level_change":
            emit(ts, "model_change", thinking=o.get("thinkingLevel"))
        elif t == "compaction":
            summary = o.get("summary") or ""
            ref = store.artifact("compaction-summary", summary) if summary else None
            emit(ts, "compaction", reason="imported", tokensBefore=o.get("tokensBefore"),
                 summaryChars=len(summary), summary=ref, fromExtension=o.get("fromHook"))
        elif t == "message":
            m = o.get("message") or {}
            role = m.get("role")
            if role == "user":
                c = m.get("content")
                text = "\n".join(x.get("text", "") for x in c if isinstance(x, dict)) if isinstance(c, list) else str(c or "")
                prev, ref = store.spill("user_input", text, 2000)
                emit(ts, "user_input", chars=len(text), preview=prev, artifact=ref)
            elif role == "assistant":
                chars = {"thinking": 0, "text": 0, "args": 0}
                calls = []
                for b in m.get("content") or []:
                    bt = b.get("type")
                    if bt == "thinking":
                        chars["thinking"] += len(b.get("thinking") or "")
                    elif bt == "text":
                        chars["text"] += len(b.get("text") or "")
                    elif bt == "toolCall":
                        js = json.dumps(b.get("arguments") or {})
                        chars["args"] += len(js)
                        calls.append({"id": b.get("id"), "name": b.get("name"), "argChars": len(js)})
                        args = b.get("arguments") or {}
                        shown = args["command"] if isinstance(args.get("command"), str) else js
                        _, ref = store.spill("%s-args" % b.get("name"), js, 400)
                        emit(ts, "tool_call", id=b.get("id"), name=b.get("name"), argChars=len(js),
                             preview=redact_short(shown), artifact=ref)
                u = m.get("usage") or {}
                emit(ts, "turn", model="%s/%s" % (m.get("provider"), m.get("model")) if m.get("model") else None,
                     thinking=m.get("thinkingLevel"), stop=m.get("stopReason"), error=m.get("errorMessage"),
                     ms=m.get("durationMs"),
                     usage={"input": u.get("input"), "output": u.get("output"), "cacheRead": u.get("cacheRead"),
                            "cacheWrite": u.get("cacheWrite"), "cost": (u.get("cost") or {}).get("total")},
                     ctxTokens=(u.get("input") or 0) + (u.get("cacheRead") or 0), chars=chars, toolCalls=calls)
            elif role == "toolResult":
                text = "\n".join(x.get("text", "") for x in m.get("content") or [] if isinstance(x, dict))
                prev, ref = store.spill("%s-result" % m.get("toolName"), text, 600)
                emit(ts, "tool_result", id=m.get("toolCallId"), name=m.get("toolName"), isError=bool(m.get("isError")),
                     ms=m.get("durationMs"), outChars=len(text), preview=prev, artifact=ref)
    emit(rows[-1].get("timestamp", "1970-01-01T00:00:00.000Z") if rows else "1970-01-01T00:00:00.000Z", "session_end", imported_events=n)
    with open(marker, "w") as f:
        json.dump({"session": sid, "source": os.path.abspath(a.file), "events": n}, f)
    print("imported %d events from %s into %s" % (n, a.file, a.dir))
    return 0


def redact_short(text):
    from loomtrace import redact
    return redact(text[:400])


def load(a, types):
    evs = read_events(a.dir, types=types, session=getattr(a, "session", None))
    if not evs:
        print("no events in %s" % a.dir, file=sys.stderr)
    return evs


def hours(ms):
    return ms / 3.6e6


def cmd_summary(a):
    evs = load(a, {"turn", "tool_call", "tool_result", "compaction", "session_start"})
    turns = [e for e in evs if e["type"] == "turn"]
    if not turns:
        return 1
    out = sum((e.get("usage") or {}).get("output") or 0 for e in turns)
    gen = sum(e.get("ms") or 0 for e in turns)
    big = [e for e in turns if ((e.get("usage") or {}).get("output") or 0) > 8000]
    print("turns %d  generation %.1fh  output %.2fM tok" % (len(turns), hours(gen), out / 1e6))
    print("turns >8k output tokens: %d = %.1fh, %.0f%% of output" % (
        len(big), hours(sum(e.get("ms") or 0 for e in big)),
        100 * sum((e["usage"] or {}).get("output") or 0 for e in big) / max(1, out)))
    ctx = [e["ctxTokens"] for e in turns if e.get("ctxTokens")]
    comps = [e.get("tokensBefore") or 0 for e in evs if e["type"] == "compaction"]
    if ctx:
        print("context: mean %dk  max %dk  turns >400k: %d  compactions at %s k" % (
            sum(ctx) // len(ctx) // 1000, max(ctx) // 1000, sum(c > 400000 for c in ctx), [c // 1000 for c in comps]))
    print("cost $%.2f  cacheRead %.0fM tok" % (
        sum((e.get("usage") or {}).get("cost") or 0 for e in turns),
        sum((e.get("usage") or {}).get("cacheRead") or 0 for e in turns) / 1e6))
    ch = collections.Counter()
    for e in turns:
        for k, v in (e.get("chars") or {}).items():
            ch[k] += v
    print("generated chars:", dict(ch))
    print_tools(evs)
    return 0


def print_tools(evs):
    res = {e["id"]: e for e in evs if e["type"] == "tool_result"}
    stats = collections.defaultdict(lambda: [0, 0, 0, 0])
    for e in evs:
        if e["type"] != "tool_call":
            continue
        s = stats[e["name"]]
        s[0] += 1
        s[1] += e.get("argChars") or 0
        s[2] += bool(res.get(e["id"], {}).get("isError"))
        s[3] = max(s[3], e.get("argChars") or 0)
    print("%-14s%6s%8s%8s%8s" % ("tool", "n", "argKB", "errors", "maxKB"))
    for name, (n, c, err, mx) in sorted(stats.items(), key=lambda x: -x[1][1]):
        print("%-14s%6d%8.0f%8d%8.1f" % (name, n, c / 1000, err, mx / 1000))
    slow = [e.get("ms") or 0 for e in res.values() if e.get("name") == "bash"]
    print("bash: %d calls, %d over 1 min = %.1fh waiting" % (
        len(slow), sum(s > 60000 for s in slow), hours(sum(s for s in slow if s > 60000))))


def cmd_tools(a):
    print_tools(load(a, {"tool_call", "tool_result"}))
    return 0


def cmd_stages(a):
    evs = load(a, {"stage"})
    by = collections.defaultdict(list)
    for e in evs:
        by[e.get("name")].append(e)
    print("%-12s%6s%8s%10s%10s" % ("stage", "n", "fail%", "med s", "max s"))
    for name, es in sorted(by.items()):
        secs = [e.get("seconds") or 0 for e in es]
        fails = sum(1 for e in es if not e.get("ok"))
        print("%-12s%6d%7.0f%%%10.1f%10.1f" % (name, len(es), 100 * fails / len(es), statistics.median(secs), max(secs)))
    return 0


def cmd_slow(a):
    evs = [e for e in load(a, {"tool_result"}) if e.get("ms")]
    for e in sorted(evs, key=lambda e: -e["ms"])[: a.n]:
        print("%7.1fs %-8s %s" % (e["ms"] / 1000, e.get("name"), (e.get("preview") or "")[:100].replace("\n", " ")))
    return 0


def paths_in(name, preview):
    return {p.split("/")[-1] for p in re.findall(r"[\w./-]+\.(?:py|md|loom|json|sh)\b", preview or "")}


def cmd_rereads(a):
    evs = load(a, {"tool_call", "compaction"})
    calls = []
    comps = []
    for e in evs:
        if e["type"] == "compaction":
            comps.append(len(calls))
        else:
            calls.append(e)
    tot = seen = 0
    for k in comps:
        before = set()
        for c in calls[:k]:
            before |= paths_in(c["name"], c.get("preview"))
        r = h = 0
        for c in calls[k:k + a.n]:
            if c["name"] in ("read", "bash"):
                ps = paths_in(c["name"], c.get("preview"))
                if ps:
                    r += 1
                    h += ps <= before
        print("after compaction at call %d: %d file-touching calls, %d on files already seen" % (k, r, h))
        tot += r
        seen += h
    if tot:
        print("overall %d of %d (%.0f%%)" % (seen, tot, 100 * seen / tot))
    return 0


def cmd_grep(a):
    for e in load(a, None):
        if a.text.lower() in json.dumps(e).lower():
            print(json.dumps(e)[:300])
    return 0


def cmd_artifact(a):
    text = Store(a.dir).read_artifact(a.sha)
    if text is None:
        print("no such artifact", file=sys.stderr)
        return 1
    sys.stdout.write(text)
    return 0


def cmd_export(a):
    evs = read_events(a.dir)
    shas = set()

    def walk(v):
        if isinstance(v, dict):
            if isinstance(v.get("sha"), str) and re.fullmatch(r"[0-9a-f]{64}", v["sha"]):
                shas.add(v["sha"])
            for x in v.values():
                walk(x)
        elif isinstance(v, list):
            for x in v:
                walk(x)

    for e in evs:
        walk(e)
    with tarfile.open(a.out, "w:gz") as tf:
        for f in sorted(os.listdir(a.dir)):
            if re.fullmatch(r"events-\d{4}-\d{2}-\d{2}\.jsonl", f):
                tf.add(os.path.join(a.dir, f), arcname="trace/" + f)
        for sha in sorted(shas):
            p = os.path.join(a.dir, "artifacts", sha[:2], sha + ".gz")
            if os.path.exists(p):
                tf.add(p, arcname="trace/artifacts/%s/%s.gz" % (sha[:2], sha))
        info = tarfile.TarInfo("trace/README.txt")
        body = b"loom-distro trace bundle. Schema: docs/trace-schema.md. Already redacted.\n"
        info.size = len(body)
        tf.addfile(info, io.BytesIO(body))
    print("wrote %s: %d events, %d artifacts" % (a.out, len(evs), len(shas)))
    return 0


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--dir", default=os.environ.get("LOOM_TRACE_DIR", ".loom-distro/trace"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("import"); p.add_argument("file"); p.add_argument("--force", action="store_true"); p.set_defaults(fn=cmd_import)
    p = sub.add_parser("summary"); p.add_argument("--session"); p.set_defaults(fn=cmd_summary)
    p = sub.add_parser("tools"); p.add_argument("--session"); p.set_defaults(fn=cmd_tools)
    p = sub.add_parser("stages"); p.set_defaults(fn=cmd_stages)
    p = sub.add_parser("slow"); p.add_argument("n", type=int, nargs="?", default=10); p.set_defaults(fn=cmd_slow)
    p = sub.add_parser("rereads"); p.add_argument("n", type=int, nargs="?", default=15); p.set_defaults(fn=cmd_rereads)
    p = sub.add_parser("grep"); p.add_argument("text"); p.set_defaults(fn=cmd_grep)
    p = sub.add_parser("artifact"); p.add_argument("sha"); p.set_defaults(fn=cmd_artifact)
    p = sub.add_parser("export"); p.add_argument("out"); p.set_defaults(fn=cmd_export)
    a = ap.parse_args()
    sys.exit(a.fn(a))


if __name__ == "__main__":
    main()
