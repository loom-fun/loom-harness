"""The numeric gate's measurements (quality.numericGate; lib/numericgate.ts; docs/numeric-gate.md).

GPU subcommands run one undrafted (draft_depth 0) loom-serve on one package, are resumable (OUT/run.jsonl) and stop
before --deadline-s, so one GPU lock hold stays short; the server is stopped on every exit (loomserve.Server, also
when its registration fails). Exit 3 means the instrument is missing (the kit has no P11 digest, a fixed set is absent):
the gate reports "cannot run" and holds the trial.

  digest      P11 digest records (kit q13) for each item of a set, at all or the last n positions. --split-half:
              a prefix request first, so the full request is computed from the split (the prefix cache serves the rest).
  split       for each item and each split point: the prefix request, then the full prompt (digest from the split).
  greedy      greedy text (T=0, thinking off) for each prompt.
  lead        the full-vocab logits at decode step k (P01 readback): the reference's lead at a greedy divergence.
  gsm8k       GSM8K accuracy (pinned test split), greedy, 4 concurrent requests.
  niah        needle-in-a-haystack cases at long context.
  stats       tier 4 numbers: KLD (top-K lower bound), top-1, confident top-1, paired-bootstrap NLL change per category.
  splitcheck  tier 2: row checksums of split runs vs one-pass runs.
  greedycheck tier 5: the first differing token per prompt.
"""
import argparse
import hashlib
import json
import math
import os
import re
import struct
import sys
import time
import urllib.request

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
P11D_MAGIC = 0x50313144


def gtt_used_mib():
    import glob
    vals = []
    for f in glob.glob("/sys/class/drm/card*/device/mem_info_gtt_used"):
        try:
            vals.append(int(open(f).read()) // 1048576)
        except (OSError, ValueError):
            pass
    return max(vals) if vals else None


def wait_gtt_settled(settle_s=None, max_s=180):
    """The previous server's fixed pool is torn down after its process exits: start only once GTT use stops falling
    (qwen35 gate_self_consistency.wait_gpu_released: a server started under that pressure lost readbacks)."""
    settle_s = float(os.environ.get("NUMERIC_GATE_SETTLE_S", "8")) if settle_s is None else settle_s
    t0, prev, still = time.time(), None, 0.0
    while settle_s > 0 and time.time() - t0 < max_s:
        cur = gtt_used_mib()
        if cur is None:
            return
        still = still + 1.0 if prev is not None and cur >= prev else 0.0
        if still >= settle_s:
            return
        prev = cur
        time.sleep(1.0)


class Missing(Exception):
    """An instrument is missing: exit 3, the gate reports "cannot run"."""


# ---------------------------------------------------------------------------------------------------------- records


def done_keys(out):
    p = os.path.join(out, "run.jsonl")
    got = {}
    if os.path.exists(p):
        for line in open(p):
            d = json.loads(line)
            if d.get("ok"):
                got[d["key"]] = d
    return got


def load_set(path, need=1):
    if not path or not os.path.exists(path):
        raise Missing(f"the fixed set {path!r} does not exist")
    items = json.load(open(path))
    if len(items) < need:
        raise Missing(f"{path} has {len(items)} items, fewer than {need}")
    return items


def body(model, messages, max_tokens, thinking=False, **kw):
    extra = (
        {"enable_thinking": True, "chat_template_kwargs": {"enable_thinking": True}}
        if thinking
        else {"enable_thinking": False, "reasoning_effort": "none", "chat_template_kwargs": {"enable_thinking": False}}
    )
    return {
        "model": model, "messages": messages, "max_tokens": max_tokens,
        "temperature": 0.0, "top_p": 1.0, "top_k": 0, "seed": 42,
        "stream": False, **extra, **kw,
    }


def extract_message_fields(msg):
    """Extract content, reasoning_content, tool_calls, and a canonical combined string for deterministic comparison."""
    if isinstance(msg, str):
        return msg, "", [], msg
    msg = msg or {}
    content = msg.get("content") or ""
    reasoning = msg.get("reasoning_content") or ""
    tcalls = msg.get("tool_calls") or []
    parts = []
    if reasoning:
        parts.append(f"[thinking]\n{reasoning}\n[/thinking]")
    if content:
        parts.append(content)
    if tcalls:
        canon = []
        for tc in tcalls:
            fn = (tc.get("function") or {}) if isinstance(tc, dict) else {}
            args = fn.get("arguments")
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    pass
            canon.append({"name": fn.get("name"), "arguments": args})
        parts.append("[tool_calls]" + json.dumps(canon, sort_keys=True, ensure_ascii=False) + "[/tool_calls]")
    return content, reasoning, tcalls, "\n".join(parts)


def post(url, b, timeout=3600):
    req = urllib.request.Request(url + "/v1/chat/completions", data=json.dumps(b).encode(), headers={"Content-Type": "application/json"})
    return json.loads(urllib.request.urlopen(req, timeout=timeout).read().decode())


class _Enc:
    def __init__(self, ids, offsets):
        self.ids, self.offsets = ids, offsets


class _Whitespace:
    """{"type": "whitespace"}: tokens are whitespace-separated words (the gate's tests; no tokenizers package)."""

    def encode(self, text, add_special_tokens=False):
        spans = [(m.start(), m.end()) for m in re.finditer(r"\S+", text)]
        return _Enc([sum(map(ord, text[a:b])) for a, b in spans], spans)

    def decode(self, ids):
        return " ".join(map(str, ids))


def load_tokenizer(path):
    try:
        if json.load(open(path)).get("type") == "whitespace":
            return _Whitespace()
    except (OSError, ValueError, AttributeError):
        pass
    from tokenizers import Tokenizer
    return Tokenizer.from_file(path)


def truncate_messages(messages, tokenizer, keep):
    """The messages with the last message's content cut to its first `keep` content tokens (a prefix request)."""
    tok = load_tokenizer(tokenizer)
    last = messages[-1]["content"]
    enc = tok.encode(last, add_special_tokens=False)
    keep = max(1, min(keep, len(enc.ids)))
    cut = enc.offsets[keep - 1][1]
    return messages[:-1] + [{**messages[-1], "content": last[:cut]}]


# ----------------------------------------------------------------------------------------------------- GPU sessions


class Session:
    """One undrafted server on one package, resumable work items under a deadline."""

    def __init__(self, a):
        sys.path.insert(0, HERE)
        self.a = a
        self.t0 = time.time()
        self.took = []
        os.makedirs(a.out, exist_ok=True)
        self.done = done_keys(a.out)
        self.log = open(os.path.join(a.out, "run.jsonl"), "a")

    def rec(self, d):
        d["t"] = time.strftime("%H:%M:%S")
        self.log.write(json.dumps(d) + "\n")
        self.log.flush()

    def fits(self, weight=1.0):
        need = max([self.a.est_s * weight] + self.took)
        return time.time() - self.t0 + need <= self.a.deadline_s

    def __enter__(self):
        from loomserve import Server, model_id
        self.model = model_id(self.a.pkg)
        dep = os.path.join(self.a.out, "deployment.json")
        json.dump({"name": self.model, "model": {"path": os.path.join(os.path.abspath(self.a.pkg), "model.json")}, "definition": {"kind": "text", "draft_depth": 0}}, open(dep, "w"))
        wait_gtt_settled()
        self.srv = Server(self.a.pkg, os.path.join(self.a.out, "server.log"), model_file=dep, venv=self.a.venv).__enter__()
        self.url = self.srv.url
        return self

    def __exit__(self, *exc):
        self.srv.__exit__(*exc)
        return False

    def report(self, keys):
        after = done_keys(self.a.out)
        n = sum(1 for k in keys if k in after)
        print(json.dumps({"complete": n == len(keys), "done": n, "left": len(keys) - n, "s": round(time.time() - self.t0, 1)}))


def p01(a):
    sys.path.insert(0, a.kit)
    sys.path.insert(0, os.path.join(a.kit, "draft"))
    os.environ["P01_KIT"] = a.kit
    import p01_client
    try:
        import gen_p01_hooks as H
        consts = (H.P11D_HDR_OFF, H.P11D_DATA_OFF, H.P11D_REC_BYTES, H.P11D_MAX_ROWS)
    except (ImportError, AttributeError):
        consts = None
    return p01_client, consts


def read_digest(cli, consts):
    hdr_off, data_off, rec_bytes, _ = consts
    magic, n, first, k = struct.unpack("<4i", cli.read_bytes(5, hdr_off, 16, drafted=False))
    if magic != P11D_MAGIC:
        raise RuntimeError(f"no P11 digest header (magic {magic:#x})")
    raw = cli.read_bytes(5, data_off, n * (32 + 8 * k), drafted=False)
    return first, k, raw


def unpack_digest(raw, k):
    dt = np.dtype([("pos", "<i4"), ("argmax", "<i4"), ("next_id", "<i4"), ("checksum", "<u4"), ("lse", "<f4"), ("next_logit", "<f4"),
                   ("top1", "<f4"), ("top2", "<f4"), ("ids", "<i4", (k,)), ("logits", "<f4", (k,))])
    return np.frombuffer(raw, dtype=dt)


def assert_logits_enabled(pkg):
    """Fail closed before launching loom-serve if model.json has llm.logits disabled (alloc 5 would OOB on P11D)."""
    mp = os.path.join(pkg, "model.json")
    if not os.path.isfile(mp):
        return
    m = json.load(open(mp))
    for v in (m.get("variants") or {}).values():
        for s in (v.get("services") or {}).values():
            if not (s.get("config") or {}).get("llm.logits"):
                raise RuntimeError(f"{mp} has llm.logits=false; enable llm.logits=true on a hooks-on twin before running P11D digest/lead")


def assert_hooks_present(pkg, require_p11d=True):
    """Fail fast before taking a GPU lock / launching loom-serve if pkg lacks P01 readback or P11D digest hooks."""
    assert_logits_enabled(pkg)
    ctrl = os.path.join(pkg, "program", "control.loom")
    if os.path.isfile(ctrl):
        txt = open(ctrl, "r", errors="ignore").read()
        if "func.def" in txt and ("p01_rb_key" not in txt and "p01_readback" not in txt):
            raise RuntimeError(f"{ctrl} lacks p01_readback hooks (built with P01_HOOKS=0?); pass a hooks-on twin package")
    if require_p11d:
        llm = os.path.join(pkg, "program", "llm.loom")
        if os.path.isfile(llm):
            txt = open(llm, "r", errors="ignore").read()
            if "kernel.def" in txt and "g_p11d_plan" not in txt:
                raise RuntimeError(f"{llm} lacks g_p11d_plan (built with P11_DIGEST=0?); pass a P11D hooks-on twin package")


def digest_cmd(a, split_mode):
    p01_client, consts = p01(a)
    if consts is None:
        raise Missing("the kit has no P11 digest (P11D_* in kit/draft/gen_p01_hooks.py; queue item q13)")
    assert_hooks_present(a.pkg, require_p11d=True)
    items = load_set(a.set)
    work = []
    for it in items:
        if split_mode:
            work += [(it, at) for at in it["at"]]
        else:
            work.append((it, None))
    key = lambda it, at: it["id"] if at is None else f"{it['id']}@{at}"
    keys = [key(it, at) for it, at in work]
    s = Session(a)
    left = [(it, at) for it, at in work if key(it, at) not in s.done]
    if not left:
        return s.report(keys)
    # One split point per prompt per server: after a split run the prefix cache holds the whole prompt, so a second
    # split of it in the same session would be served from the cache. The next block (a fresh server) takes the next.
    used = set()
    with s:
        cli = p01_client.P01Client(s.url, a.tokenizer, model=s.model)
        for it, at in left:
            if it["id"] in used:
                continue
            if not s.fits(1 + len(json.dumps(it["messages"])) / 200000):
                break
            used.add(it["id"])
            t1 = time.time()
            pos = it.get("positions", "all")
            # The split tier compares checksums only: a 32-byte record per row (k 0), not the corpus's top-256.
            k = 0 if split_mode or a.checksums else 256
            spec = {"positions": "all", "digest": True, "k": k} if pos == "all" else {"positions": "last", "n": int(pos["last"]), "digest": True, "k": k}
            cut = at if at is not None else (None if not a.split_half else -1)
            if cut is not None:
                msgs = it["messages"]
                if cut == -1:   # the noise floor: split at half the last message's content
                    cut = len(load_tokenizer(a.tokenizer).encode(msgs[-1]["content"], add_special_tokens=False).ids) // 2
                cli.post(body(s.model, truncate_messages(msgs, a.tokenizer, cut), 1), timeout=3600)
            r = cli.post(body(s.model, it["messages"], 1, logits=spec), timeout=3600)
            first, k, raw = read_digest(cli, consts)
            name = key(it, at).replace("/", "_")
            open(os.path.join(a.out, name + ".p11d"), "wb").write(raw)
            s.took.append(time.time() - t1)
            s.rec({"key": key(it, at), "ok": True, "id": it["id"], "at": at, "first_pos": first, "k": k, "rows": len(raw) // (32 + 8 * k),
                   "plen": (r.get("usage") or {}).get("prompt_tokens"), "s": round(time.time() - t1, 1)})
    s.report(keys)


def greedy_cmd(a):
    items = load_set(a.set, a.min_items)
    s = Session(a)
    keys = [it["id"] for it in items]
    left = [it for it in items if it["id"] not in s.done]
    if not left:
        return s.report(keys)
    with s:
        for it in left:
            if not s.fits():
                break
            t1 = time.time()
            r = post(s.url, body(s.model, it["messages"], a.tokens))
            s.took.append(time.time() - t1)
            msg = r["choices"][0]["message"]
            content, reasoning, tcalls, text = extract_message_fields(msg)
            s.rec({
                "key": it["id"], "ok": True, "text": text,
                "content": content, "reasoning_content": reasoning, "tool_calls": tcalls,
                "plen": (r.get("usage") or {}).get("prompt_tokens"), "s": round(time.time() - t1, 1),
            })
    s.report(keys)


def lead_cmd(a):
    """For each {id: k}: the top-1/top-2 lead margin at decode step k (P11D digest when available, else P01 f32 row)."""
    p01_client, consts = p01(a)
    assert_hooks_present(a.pkg, require_p11d=(consts is not None))
    items = {it["id"]: it for it in load_set(a.set)}
    want = json.loads(a.at)
    s = Session(a)
    keys = [f"{i}@{k}" for i, k in want.items()]
    left = [(i, k) for i, k in want.items() if f"{i}@{k}" not in s.done]
    if not left:
        return s.report(keys)
    with s:
        cli = p01_client.P01Client(s.url, a.tokenizer, model=s.model)
        for i, k in left:
            if not s.fits():
                break
            t1 = time.time()
            if consts is not None:
                spec = {"positions": "last", "n": 1, "digest": True, "k": 256}
                r = cli.post(body(s.model, items[i]["messages"], k + 1, logits=spec), timeout=3600)
                plen = (r.get("usage") or {}).get("prompt_tokens")
                first, kk, raw = read_digest(cli, consts)
                arr = unpack_digest(raw, kk)
                ok = plen is not None and len(arr) >= 1
                rec = {"key": f"{i}@{k}", "ok": ok, "first_pos": int(first), "plen": plen, "s": round(time.time() - t1, 1)}
                if ok:
                    row = arr[-1]
                    rec.update({"argmax": int(row["argmax"]), "top1": float(row["top1"]), "top2": float(row["top2"]),
                                "lead": float(row["top1"] - row["top2"])})
            else:
                r = cli.post(body(s.model, items[i]["messages"], k + 1, logits=True), timeout=3600)
                plen = (r.get("usage") or {}).get("prompt_tokens")
                hdr = cli.read_p11_header(drafted=False)
                ok = plen is not None and hdr["magic"] == 0x5031314C and hdr["first_pos"] == plen - 1 + k
                row = cli.read_f32_row(5, 32768, drafted=False) if ok else None
                rec = {"key": f"{i}@{k}", "ok": ok, "hdr": hdr, "plen": plen, "s": round(time.time() - t1, 1)}
                if row is not None:
                    top = np.sort(row.astype(np.float64))[-2:]
                    rec.update({"argmax": int(np.argmax(row)), "lead": float(top[1] - top[0])})
            s.took.append(time.time() - t1)
            s.rec(rec)
    s.report(keys)


def gsm8k_answer(text):
    m = re.findall(r"####\s*\$?\s*(-?[\d,]*\.?\d+)", text)
    nums = m or re.findall(r"-?[\d,]*\.?\d+", text)
    if not nums:
        return None
    try:
        return float(nums[-1].replace(",", ""))
    except ValueError:
        return None


def gsm8k_cmd(a):
    from concurrent.futures import ThreadPoolExecutor
    if not a.file or not os.path.exists(a.file):
        raise Missing(f"the GSM8K file {a.file!r} does not exist")
    rows = [json.loads(l) for l in open(a.file)][: a.limit or None]
    s = Session(a)
    keys = [str(r["id"]) for r in rows]
    left = [r for r in rows if str(r["id"]) not in s.done]
    if not left:
        return s.report(keys)
    with s:
        def one(r):
            q = r["question"] + "\n\nSolve the problem step by step. End with a final line of the form '#### <number>'."
            out = post(s.url, body(s.model, [{"role": "user", "content": q}], a.tokens))
            msg = out["choices"][0]["message"]
            text = (msg.get("content") or "") or (msg.get("reasoning_content") or "")
            gold = gsm8k_answer(r["answer"].split("####")[-1])
            got = gsm8k_answer(text)
            return {"key": str(r["id"]), "ok": True, "correct": got is not None and gold is not None and abs(got - gold) < 1e-6, "got": got, "gold": gold}
        with ThreadPoolExecutor(4) as ex:
            for i in range(0, len(left), 16):
                if not s.fits(4):
                    break
                t1 = time.time()
                for rec in ex.map(one, left[i:i + 16]):
                    s.rec(rec)
                s.took.append(time.time() - t1)
    s.report(keys)


def niah_cmd(a):
    """Needle in a haystack: a passphrase sentence at depth d of real text of n tokens; the answer must contain it."""
    tok = load_tokenizer(a.tokenizer)
    hay = open(a.haystack, encoding="utf-8").read()
    enc = tok.encode(hay, add_special_tokens=False)
    cases = [(n, d) for n in [int(x) for x in a.lengths.split(",")] for d in (0.1, 0.5, 0.9)]
    s = Session(a)
    keys = [f"{n}@{d}" for n, d in cases]
    left = [(n, d) for n, d in cases if f"{n}@{d}" not in s.done]
    if not left:
        return s.report(keys)
    with s:
        for n, d in left:
            if not s.fits(1 + n / 32768):
                break
            t1 = time.time()
            word = f"amber-{(n * 7 + int(d * 10)) % 9973:04d}"
            start = 2000
            body_text = hay[enc.offsets[start][0]:enc.offsets[start + n][1]]
            cut = int(len(body_text) * d)
            text = body_text[:cut] + f"\n\nThe secret passphrase is {word}.\n\n" + body_text[cut:]
            q = text + "\n\nWhat is the secret passphrase mentioned in the text above? Answer with the passphrase only."
            r = post(s.url, body(s.model, [{"role": "user", "content": q}], 16))
            msg = r["choices"][0]["message"]
            got = (msg.get("content") or "") or (msg.get("reasoning_content") or "")
            s.took.append(time.time() - t1)
            s.rec({"key": f"{n}@{d}", "ok": True, "pass": word in got, "got": got[:80], "s": round(time.time() - t1, 1)})
    s.report(keys)


def _iter_parsed_tool_calls(msg_or_text):
    """Yield (name, args_dict) from structured OpenAI tool_calls AND <tool_call> blocks (incl. stripped </tool_call>)."""
    content, reasoning, tcalls, _ = extract_message_fields(msg_or_text)
    for tc in tcalls:
        if not isinstance(tc, dict):
            continue
        fn = tc.get("function") if isinstance(tc.get("function"), dict) else tc
        name = fn.get("name")
        args = fn.get("arguments") or {}
        if isinstance(args, str):
            try:
                args = json.loads(args)
            except ValueError:
                args = {}
        if isinstance(name, str) and isinstance(args, dict):
            yield name, args
    dec = json.JSONDecoder()
    for blob in (content, reasoning):
        if not blob:
            continue
        # 1. Closed <tool_call>{...}</tool_call> blocks
        for m in re.findall(r"<tool_call>\s*(\{.*?\})\s*</tool_call>", blob, re.S):
            try:
                call = json.loads(m)
            except ValueError:
                continue
            args = call.get("arguments") or {}
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    args = {}
            if isinstance(call.get("name"), str) and isinstance(args, dict):
                yield call["name"], args
        # 2. Unclosed <tool_call>{... (when loom-serve strips the closing </tool_call> tag)
        for m in re.finditer(r"<tool_call>\s*(\{)", blob):
            try:
                call, _ = dec.raw_decode(blob, m.start(1))
            except ValueError:
                continue
            if not isinstance(call, dict):
                continue
            args = call.get("arguments") or {}
            if isinstance(args, str):
                try:
                    args = json.loads(args)
                except ValueError:
                    args = {}
            if isinstance(call.get("name"), str) and isinstance(args, dict):
                yield call["name"], args


def fixture_passes(fx, msg_or_text):
    """A tool fixture at T=0: a tool call (structured tool_calls OR <tool_call> XML in content/reasoning, even
    when loom-serve strips </tool_call>) naming one of the expected functions with its required arguments, or an
    exact literal echo (gufo #850's literal_protocol_raw_xml kind)."""
    exp = fx["expect"]
    content, reasoning, _, _ = extract_message_fields(msg_or_text)
    if exp["type"] == "exact":
        return (content or reasoning).strip() == exp["text"].strip()
    for name, args in _iter_parsed_tool_calls(msg_or_text):
        if name in exp["any_of"] and all(k in args for k in exp["required"].get(name, [])):
            return True
    return False


CHUNKING_TAILS = (1, 8, 9, 32, 33, 63, 64, 127, 128)


def chunking_cmd(a):
    """Prefill chunking-invariance test across matvec/GEMM tail boundaries (1, 8, 9, 32, 33, 63, 64, 127, 128).

    For each tail length S in --tails, compares a cold single-pass request of length (P + S) against a
    prefix-cached split request that hits P=4096 and prefills only the tail S at T=0 (plus optional P11 digest
    row comparison when --kit is supplied). Prints JSON {ok, matched, total, results}.
    """
    sys.path.insert(0, HERE)
    from loomserve import Server, model_id
    tails = [int(x.strip()) for x in a.tails.split(",") if x.strip()]
    os.makedirs(a.out, exist_ok=True)
    model = model_id(a.pkg)
    dep = os.path.join(a.out, "deployment.json")
    json.dump({"name": model, "model": {"path": os.path.join(os.path.abspath(a.pkg), "model.json")}, "definition": {"kind": "text", "draft_depth": 0}}, open(dep, "w"))
    wait_gtt_settled()
    filler = "Deterministic prefill chunking invariance check across matvec and GEMM tail sizes. "
    base_prefix = "[chunking-prefix]\n" + "".join(f"Row {i:05d}: {filler}\n" for i in range(250))
    warm_tail = "".join(f"Warm {i:04d}: {filler}\n" for i in range(150))
    words = "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi rho sigma tau".split()
    results = []
    with Server(a.pkg, os.path.join(a.out, "server.log"), model_file=dep, venv=a.venv) as srv:
        # 1. Warm the shared prefix past P=4096+2500 so prefix endpoint at P=4096 is captured
        post(srv.url, body(model, [{"role": "user", "content": base_prefix + warm_tail}], 2))
        # 2. Split/cached pass: hit cached prefix, prefilling only the S-token tail
        for idx, tail in enumerate(tails):
            suf = " ".join(words[(idx * 7 + j) % len(words)] for j in range(max(1, tail)))
            prompt = base_prefix + "\n" + suf + "\nContinue concisely:"
            r_hit = post(srv.url, body(model, [{"role": "user", "content": prompt}], a.tokens))
            _, _, _, hit_txt = extract_message_fields(r_hit["choices"][0]["message"])
            cached = ((r_hit.get("usage") or {}).get("prompt_tokens_details") or {}).get("cached_tokens", 0)
            results.append({"tail": tail, "cached_tokens": cached, "hit_sha": hashlib.sha256(hit_txt.encode()).hexdigest()[:16], "hit_len": len(hit_txt)})
    # 3. Cold single-pass reference (prefix_cache_capacity=0 -> every prompt is 100% cold!)
    dep_cold = os.path.join(a.out, "deployment_cold.json")
    json.dump({"name": model, "model": {"path": os.path.join(os.path.abspath(a.pkg), "model.json")}, "definition": {"kind": "text", "draft_depth": 0, "prefix_cache_capacity": 0}}, open(dep_cold, "w"))
    with Server(a.pkg, os.path.join(a.out, "server_cold.log"), model_file=dep_cold, venv=a.venv) as srv_cold:
        for idx, row in enumerate(results):
            tail = row["tail"]
            suf = " ".join(words[(idx * 7 + j) % len(words)] for j in range(max(1, tail)))
            prompt = base_prefix + "\n" + suf + "\nContinue concisely:"
            r_cold = post(srv_cold.url, body(model, [{"role": "user", "content": prompt}], a.tokens))
            _, _, _, cold_txt = extract_message_fields(r_cold["choices"][0]["message"])
            cold_cached = ((r_cold.get("usage") or {}).get("prompt_tokens_details") or {}).get("cached_tokens", 0)
            cold_sha = hashlib.sha256(cold_txt.encode()).hexdigest()[:16]
            row["cold_cached_tokens"] = cold_cached
            row["cold_sha"] = cold_sha
            row["match"] = (row["hit_sha"] == cold_sha and row["hit_len"] > 0 and row["cached_tokens"] > 0 and cold_cached == 0)
    matched = sum(1 for r in results if r["match"])
    out = {"ok": matched == len(results) and len(results) > 0, "matched": matched, "total": len(results), "results": results}
    open(os.path.join(a.out, "chunking.json"), "w").write(json.dumps(out, indent=2) + "\n")
    print(json.dumps(out))


def fixtures_cmd(a):
    """Tool/agent fixtures on one package (one short GPU block): prints {failures: [ids]} (the gate's agentCmd)."""
    sys.path.insert(0, HERE)
    from loomserve import Server, model_id
    fxs = load_set(a.set)
    os.makedirs(a.out, exist_ok=True)
    model = model_id(a.pkg)
    dep = os.path.join(a.out, "deployment.json")
    json.dump({"name": model, "model": {"path": os.path.join(os.path.abspath(a.pkg), "model.json")}, "definition": {"kind": "text", "draft_depth": 0}}, open(dep, "w"))
    wait_gtt_settled()
    failures, log = [], open(os.path.join(a.out, "fixtures.jsonl"), "w")
    with Server(a.pkg, os.path.join(a.out, "server.log"), model_file=dep, venv=a.venv) as srv:
        for fx in fxs:
            extra = {"tools": fx["tools"]} if fx.get("tools") else {}
            r = post(srv.url, body(model, fx["messages"], a.tokens, **extra))
            msg = r["choices"][0]["message"]
            content, reasoning, tcalls, text = extract_message_fields(msg)
            ok = fixture_passes(fx, msg)
            log.write(json.dumps({
                "id": fx["id"], "pass": ok, "text": text,
                "content": content, "reasoning_content": reasoning, "tool_calls": tcalls,
            }) + "\n")
            if not ok:
                failures.append(fx["id"])
    print(json.dumps({"failures": failures, "n": len(fxs)}))


# ---------------------------------------------------------------------------------------------------------- analysis


def load_digests(d):
    out = {}
    for key, r in done_keys(d).items():
        raw = open(os.path.join(d, key.replace("/", "_") + ".p11d"), "rb").read()
        rows = unpack_digest(raw, r["k"])
        out[key] = {int(x["pos"]): x for x in rows}
    return out


def kld_lower_bound(r, c):
    """KL(ref || cand) lower bound from both rows' top-K: the shared ids exactly, everything else as one tail group."""
    lp = r["logits"].astype(np.float64) - float(r["lse"])
    lq_all = {int(i): float(v) - float(c["lse"]) for i, v in zip(c["ids"], c["logits"])}
    shared = [(float(lp[j]), lq_all[int(i)]) for j, i in enumerate(r["ids"]) if int(i) in lq_all]
    p = np.array([math.exp(x) for x, _ in shared])
    q = np.array([math.exp(y) for _, y in shared])
    kl = float(np.sum(p * (np.log(np.maximum(p, 1e-300)) - np.log(np.maximum(q, 1e-300))))) if len(shared) else 0.0
    pt, qt = max(0.0, 1.0 - float(p.sum())), max(1e-300, 1.0 - float(q.sum()))
    if pt > 0:
        kl += pt * math.log(pt / qt)
    tail = max(0.0, 1.0 - float(np.exp(lp).sum()))
    return max(kl, 0.0), tail


def compare_sets(ref, cand, cats):
    rows = []
    for key, rr in ref.items():
        cc = cand.get(key)
        if cc is None:
            continue
        for pos, r in rr.items():
            c = cc.get(pos)
            if c is None or int(r["next_id"]) < 0:
                continue
            kl, tail = kld_lower_bound(r, c)
            rows.append({"cat": cats.get(key, "?"), "kl": kl, "tail": tail, "top1": int(r["argmax"]) == int(c["argmax"]),
                         "lead": float(r["top1"] - r["top2"]), "dnll": (float(c["lse"]) - float(c["next_logit"])) - (float(r["lse"]) - float(r["next_logit"]))})
    return rows


def bootstrap_ci(x, n, seed=1234):
    x = np.asarray(x, np.float64)
    if not len(x):
        return [0.0, 0.0]
    rng = np.random.default_rng(seed)
    means = x[rng.integers(0, len(x), size=(n, len(x)))].mean(axis=1)
    return [float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5))]


def summarize(rows, boot, lead):
    if not rows:
        return {"positions": 0}
    kl = np.array([r["kl"] for r in rows])
    conf = [r for r in rows if r["lead"] > lead]
    dn = [r["dnll"] for r in rows]
    by = {}
    for cat in sorted({r["cat"] for r in rows}):
        d = [r["dnll"] for r in rows if r["cat"] == cat]
        by[cat] = {"positions": len(d), "dnll": float(np.mean(d)), "ci": bootstrap_ci(d, boot)}
    return {"positions": len(rows), "kld_mean": float(kl.mean()), "kld_median": float(np.median(kl)), "kld_p99": float(np.percentile(kl, 99)),
            "kld_max": float(kl.max()), "tail_mean": float(np.mean([r["tail"] for r in rows])), "top1": float(np.mean([r["top1"] for r in rows])),
            "confident": len(conf), "top1_confident": float(np.mean([r["top1"] for r in conf])) if conf else 1.0,
            "dnll": float(np.mean(dn)), "ci": bootstrap_ci(dn, boot), "by_category": by}


def stats_cmd(a):
    cats = {it["id"]: it.get("category", "?") for it in load_set(a.set)}
    ref, cand = load_digests(a.ref), load_digests(a.cand)
    out = {"cand": summarize(compare_sets(ref, cand, cats), a.boot, a.lead)}
    if a.floor:
        out["floor"] = summarize(compare_sets(ref, load_digests(a.floor), cats), a.boot, a.lead)
    print(json.dumps(out))


def splitcheck_cmd(a):
    one, split = load_digests(a.one), load_digests(a.split)
    res = []
    for key, rows in split.items():
        base = one.get(key.split("@")[0], {})
        first = min(rows) if rows else None
        bad = [p for p, r in rows.items() if p not in base or int(base[p]["checksum"]) != int(r["checksum"])]
        res.append({"key": key, "first_pos": first, "rows": len(rows), "mismatched": len(bad), "first_bad": min(bad) if bad else None})
    print(json.dumps({"items": res}))


def greedycheck_cmd(a):
    tok = load_tokenizer(a.tokenizer)
    ref, cand = done_keys(a.ref), done_keys(a.cand)
    res = []
    for key, r in ref.items():
        c = cand.get(key)
        if c is None:
            res.append({"id": key, "missing": True})
            continue
        if r["text"] == c["text"]:
            res.append({"id": key, "identical": True})
            continue
        ia, ib = tok.encode(r["text"], add_special_tokens=False).ids, tok.encode(c["text"], add_special_tokens=False).ids
        at = next((i for i, (x, y) in enumerate(zip(ia, ib)) if x != y), min(len(ia), len(ib)))
        res.append({"id": key, "identical": False, "at": at})
    print(json.dumps({"items": res}))


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    def gpu(name):
        p = sub.add_parser(name)
        p.add_argument("--pkg", required=True)
        p.add_argument("--out", required=True)
        p.add_argument("--venv", default=None)
        p.add_argument("--tokenizer", default="")
        p.add_argument("--deadline-s", type=float, default=840)
        p.add_argument("--est-s", type=float, default=45)
        return p
    for name in ("digest", "split"):
        p = gpu(name)
        p.add_argument("--set", required=True)
        p.add_argument("--kit", required=True)
        p.add_argument("--split-half", action="store_true")
        p.add_argument("--checksums", action="store_true", help="checksum-only records (k 0): the split tier's one-pass run")
    p = gpu("greedy")
    p.add_argument("--set", required=True)
    p.add_argument("--tokens", type=int, default=256)
    p.add_argument("--min-items", type=int, default=1)
    p = gpu("lead")
    p.add_argument("--set", required=True)
    p.add_argument("--kit", required=True)
    p.add_argument("--at", required=True)
    p = gpu("gsm8k")
    p.add_argument("--file", required=True)
    p.add_argument("--limit", type=int, default=0)
    p.add_argument("--tokens", type=int, default=512)
    p = gpu("niah")
    p.add_argument("--haystack", required=True)
    p.add_argument("--lengths", default="16384,32768")
    p = sub.add_parser("fixtures")
    p.add_argument("--pkg", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--set", required=True)
    p.add_argument("--venv", default=None)
    p.add_argument("--tokens", type=int, default=1536)
    p = sub.add_parser("chunking")
    p.add_argument("--pkg", required=True)
    p.add_argument("--out", required=True)
    p.add_argument("--tails", default="1,8,9,32,33,63,64,127,128")
    p.add_argument("--venv", default=None)
    p.add_argument("--tokens", type=int, default=64)
    p = sub.add_parser("stats")
    p.add_argument("--ref", required=True)
    p.add_argument("--cand", required=True)
    p.add_argument("--floor", default="")
    p.add_argument("--set", required=True)
    p.add_argument("--boot", type=int, default=2000)
    p.add_argument("--lead", type=float, default=1.0)
    p = sub.add_parser("splitcheck")
    p.add_argument("--one", required=True)
    p.add_argument("--split", required=True)
    p = sub.add_parser("greedycheck")
    p.add_argument("--ref", required=True)
    p.add_argument("--cand", required=True)
    p.add_argument("--tokenizer", required=True)
    a = ap.parse_args()
    try:
        {"digest": lambda: digest_cmd(a, False), "split": lambda: digest_cmd(a, True), "greedy": lambda: greedy_cmd(a), "lead": lambda: lead_cmd(a),
         "gsm8k": lambda: gsm8k_cmd(a), "niah": lambda: niah_cmd(a), "stats": lambda: stats_cmd(a), "splitcheck": lambda: splitcheck_cmd(a),
         "greedycheck": lambda: greedycheck_cmd(a), "fixtures": lambda: fixtures_cmd(a), "chunking": lambda: chunking_cmd(a)}[a.cmd]()
    except Missing as e:
        print(json.dumps({"cannot": str(e)}))
        sys.exit(3)


if __name__ == "__main__":
    main()
