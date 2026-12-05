"""Shared pieces for the trace tools: the on-disk layout, redaction, reading.

Layout (must match lib/trace.ts):
  <dir>/events-YYYY-MM-DD.jsonl   one JSON event per line
  <dir>/artifacts/ab/<sha256>.gz  gzipped raw text, content addressed
"""
import gzip
import hashlib
import json
import os
import re

SCHEMA_VERSION = 1
ARTIFACT_CAP = 4 * 1024 * 1024
HEAD_KEEP = 1024 * 1024

_REDACTIONS = [
    (re.compile(r"hf_[A-Za-z0-9]{20,}"), "hf_[REDACTED]"),
    (re.compile(r"\b(sk|rk|pk)-[A-Za-z0-9_-]{16,}"), r"\1-[REDACTED]"),
    (re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"), "gh_[REDACTED]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "AKIA[REDACTED]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._~+/=-]{16,}", re.I), r"\1[REDACTED]"),
    (re.compile(r"""(authorization["']?\s*[:=]\s*["']?)[^\s"',}]{8,}""", re.I), r"\1[REDACTED]"),
    (re.compile(r"""((?:api[_-]?key|secret|token|passwd|password)["']?\s*[:=]\s*["']?)[^\s"',}]{6,}""", re.I), r"\1[REDACTED]"),
    (re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----"), "[REDACTED PRIVATE KEY]"),
]


def redact(text):
    for rx, rep in _REDACTIONS:
        text = rx.sub(rep, text)
    return text


class Store:
    def __init__(self, directory):
        self.dir = directory
        os.makedirs(os.path.join(directory, "artifacts"), exist_ok=True)
        self._seq = {}

    def artifact(self, name, text):
        raw = redact(text).encode("utf-8")
        sha = hashlib.sha256(raw).hexdigest()
        stored, truncated = raw, False
        if len(raw) > ARTIFACT_CAP:
            marker = ("\n[... %d bytes omitted by loom-distro ...]\n" % (len(raw) - ARTIFACT_CAP)).encode()
            stored = raw[:HEAD_KEEP] + marker + raw[len(raw) - (ARTIFACT_CAP - HEAD_KEEP):]
            truncated = True
        path = os.path.join(self.dir, "artifacts", sha[:2], sha + ".gz")
        if not os.path.exists(path):
            os.makedirs(os.path.dirname(path), exist_ok=True)
            tmp = "%s.%d.tmp" % (path, os.getpid())
            with open(tmp, "wb") as f:
                f.write(gzip.compress(stored, 6))
            os.replace(tmp, path)
        ref = {"sha": sha, "bytes": len(raw), "name": name}
        if truncated:
            ref["truncated"] = True
        return ref

    def spill(self, name, text, inline_max=600):
        if len(text) <= inline_max:
            return redact(text), None
        return redact(text[:inline_max]), self.artifact(name, text)

    def emit(self, session, ts, etype, **fields):
        seq = self._seq.get(session, 0)
        self._seq[session] = seq + 1
        ev = {"v": SCHEMA_VERSION, "ts": ts, "seq": seq, "session": session, "type": etype}
        ev.update(json.loads(redact(json.dumps({k: v for k, v in fields.items() if v is not None}))))
        path = os.path.join(self.dir, "events-%s.jsonl" % ts[:10])
        with open(path, "a") as f:
            f.write(json.dumps(ev) + "\n")
        return ev

    def read_artifact(self, sha):
        try:
            with gzip.open(os.path.join(self.dir, "artifacts", sha[:2], sha + ".gz"), "rb") as f:
                return f.read().decode("utf-8", "replace")
        except OSError:
            return None


def read_events(directory, types=None, session=None):
    types = set(types) if types else None
    try:
        files = sorted(f for f in os.listdir(directory) if re.fullmatch(r"events-\d{4}-\d{2}-\d{2}\.jsonl", f))
    except OSError:
        return []
    out = []
    for f in files:
        with open(os.path.join(directory, f)) as fh:
            for line in fh:
                try:
                    ev = json.loads(line)
                except ValueError:
                    continue
                if types and ev.get("type") not in types:
                    continue
                if session and ev.get("session") != session:
                    continue
                out.append(ev)
    return out
