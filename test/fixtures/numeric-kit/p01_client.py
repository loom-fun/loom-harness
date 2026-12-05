"""A stand-in for kit/p01_client.py with the P11 digest (kit q13), for the numeric gate's tests: no GPU, no server
traffic. A prompt "L=N <words>" has N positions; each position's logits over a 64-id vocabulary are a function of the
prompt and the position. The model id says which build: "numeric" adds FAKE_EPS noise to every logit; with
FAKE_SPLIT_BREAK set, rows computed after a prefix-cache hit differ slightly. The prefix cache lives in this process
(one process = one server session), as loom-serve's does.
"""
import hashlib
import os
import re
import struct

import numpy as np

VOC = 64
K = 8
HDR, DATA = 20480, 4 << 20
_cache = {}
_last = {}


def _row(key, pos, model, split):
    seed = int(hashlib.sha256(f"{key}|{pos}".encode()).hexdigest()[:8], 16)
    r = np.random.default_rng(seed).standard_normal(VOC) * 3
    if "numeric" in model:
        r = r + np.random.default_rng(seed + 1).standard_normal(VOC) * float(os.environ.get("FAKE_EPS", "0.001"))
    if split and os.environ.get("FAKE_SPLIT_BREAK") and "numeric" in model:
        r = r + 1e-3
    return r.astype(np.float32)


def _tokens(content):
    m = re.match(r"L=(\d+)", content)
    n = int(m.group(1)) if m else len(content.split())
    h = hashlib.sha256(content[:40].encode()).digest()
    return [h[i % 32] % VOC for i in range(n)], n


class P01Client:
    def __init__(self, base_url, tok_path=None, vocab=VOC, model="m", chunk_bytes=131072):
        self.model = model
        self.retries = []
        self._seq = 0

    def post(self, body, timeout=600):
        content = body["messages"][-1]["content"]
        toks, n = _tokens(content)
        key = content.split(" ", 1)[0] + "|" + content[-40:]
        # The prefix cache: a request whose content is a prefix of a cached one (by words) starts after it.
        words = content.split()
        cached = max((c for c in _cache if words[: len(c.split())] == c.split() and c != content), key=len, default=None)
        first = len(cached.split()) if cached and len(cached.split()) < n else 0
        _cache[content] = n
        spec = body.get("logits")
        if isinstance(spec, dict) and spec.get("digest"):
            full_key = _last.get("full_key", key)
            last = spec.get("n") if spec.get("positions") == "last" else None
            start = max(first, n - last) if last else first
            kk = min(int(spec.get("k", K)), K)
            recs = []
            for pos in range(start, n):
                r = _row(content, pos, self.model, first > 0)
                lse = float(np.log(np.exp(r.astype(np.float64)).sum()))
                order = np.argsort(-r)
                nxt = toks[pos + 1] if pos + 1 < n else -1
                recs.append(struct.pack("<iiiIffff", pos, int(order[0]), nxt, int(hashlib.sha256(r.tobytes()).hexdigest()[:8], 16), lse,
                                        float(r[nxt]) if nxt >= 0 else 0.0, float(r[order[0]]), float(r[order[1]]))
                            + order[:kk].astype("<i4").tobytes() + r[order[:kk]].astype("<f4").tobytes())
            _last["hdr"] = struct.pack("<4i", 0x50313144, len(recs), start, kk)
            _last["data"] = b"".join(recs)
        return {"usage": {"prompt_tokens": n}, "choices": [{"message": {"content": "ok"}}]}

    def read_bytes(self, buf_id, offset, nbytes, drafted=True):
        if offset == HDR:
            return _last["hdr"][:nbytes]
        return _last["data"][offset - DATA: offset - DATA + nbytes]
