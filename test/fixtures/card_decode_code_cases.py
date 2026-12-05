"""Known-answer cases for apply_card_decode_code.py (patches/loom-benchmark/new): the decode_code card row and the DSpark label.

usage: card_decode_code_cases.py NEW_DIR SKILLS_DIR   (NEW_DIR: patches/loom-benchmark/new; SKILLS_DIR: the installed skills,
       for the unpatched scripts, the flint card fixture, loom-kb and loom-roofline)

No GPU, no network, no model: perf.py runs against an in-process stand-in llama.cpp server, make_info.py and render_card.py
on the skill's flint fixture with synthetic decode_tps_code rows.
"""
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

new, skills = sys.argv[1], sys.argv[2]
tmp = tempfile.mkdtemp()
shutil.copytree(os.path.join(skills, "loom-benchmark"), os.path.join(tmp, "loom-benchmark"), ignore=shutil.ignore_patterns("__pycache__"))
for x in ("loom-kb", "loom-roofline", "loom-port-llm", "loom-setup"):
    if os.path.exists(os.path.join(skills, x)):
        os.symlink(os.path.join(skills, x), os.path.join(tmp, x))
S = os.path.join(tmp, "loom-benchmark", "scripts")
C = os.path.join(S, "card")
shutil.copy(os.path.join(new, "perf.py"), S)
for f in ("card_lib.py", "make_info.py", "render_card.py"):
    shutil.copy(os.path.join(new, "card", f), C)
F = os.path.join(C, "test", "flint")
ENV = {**os.environ, "LOOM_CARD_UPSTREAM": "none", "LOOM_DEVICE_RESULTS": "none"}
bad = 0


def check(name, ok, detail=""):
    global bad
    print("OK  " if ok else "FAIL", name, "" if ok else detail)
    bad += not ok


def py(*args, cwd=None, isolated=True):
    r = subprocess.run([sys.executable, *(["-I"] if isolated else ["-B"]), *args], capture_output=True, text=True, env=ENV, cwd=cwd)
    if r.returncode != 0:
        raise SystemExit(f"{' '.join(args[:2])} failed: {r.stdout[-800:]}{r.stderr[-1500:]}")
    return r.stdout


def rows(path):
    return [json.loads(x) for x in open(path) if x.strip()]


def write_rows(path, rs):
    open(path, "w").write("".join(json.dumps(r) + "\n" for r in rs))


# ---- perf.py: the code request is timed on llama.cpp too (same prompt), logged as decode_tps_code
seen = []


class Llama(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        content = req["messages"][0]["content"]
        seen.append(content)
        rate = 70.0 if "LRU cache" in content else 50.0
        body = json.dumps({"timings": {"prompt_n": 100, "prompt_per_second": 1000.0, "predicted_per_second": rate},
                           "usage": {"completion_tokens": req["max_tokens"]}}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


srv = ThreadingHTTPServer(("127.0.0.1", 0), Llama)
threading.Thread(target=srv.serve_forever, daemon=True).start()
log = os.path.join(tmp, "perf_llama.jsonl")
py(os.path.join(S, "perf.py"), f"http://127.0.0.1:{srv.server_port}", "llama", "--kind", "llama", "--no-campaign", "--repeats", "1", "--log", log, cwd=S, isolated=False)   # perf.py imports its siblings from the script's directory
srv.shutdown()
row = rows(log)[-1]
check("perf.py: decode_tps_code logged (llama.cpp: server timings of the code request)", row.get("decode_tps_code") == 70.0, row)
check("perf.py: decode_tps unchanged", row.get("decode_tps") == 50.0, row)
check("perf.py: code request asks for 300 tokens and passes the half-max_tokens rule", row["completion_tokens"].get("decode_tps_code") == [300], row)
code = [c for c in seen if "LRU cache" in c]
check("perf.py: one code request per run, prefixed by the run's nonce, last", len(code) == 1 and seen[-1] == code[0] and code[0].startswith("[")
      and code[0].endswith("Write a complete Python implementation of an LRU cache with get and put methods, type hints, docstrings and unit tests. Output only Python code."), seen[-1:])

# ---- make_info.py perf: decode_tps_code -> decode_code (Loom with acceptance, llama.cpp baseline), medians as decode
loom = rows(os.path.join(F, "evidence", "loom.jsonl"))
llama = rows(os.path.join(F, "evidence", "llama.jsonl"))
codes = iter([130.0, 140.0, 150.0, 160.0])
accs = iter([0.5, 0.6, 0.7, 0.8])
for r in loom:
    if "decode_tps" in r:
        r["decode_tps_code"] = next(codes)
        r["acceptance"] = {"decode_tps": 0.4, "decode_tps_code": next(accs)}
for r in llama:
    if "decode_tps" in r:
        r["decode_tps_code"] = 80.0
write_rows(os.path.join(tmp, "loom.jsonl"), loom)
write_rows(os.path.join(tmp, "llama.jsonl"), llama)
SRC = ["--device", os.path.join(F, "evidence", "device.json"), "--hrx-loom", os.path.join(F, "evidence", "hrx_loom.json"),
       "--package", os.path.join(F, "pkg")]
PERF = ["--c4-loom", os.path.join(F, "evidence", "c4_loom_runs.txt"), "--c4-llama", os.path.join(F, "evidence", "c4_llama_runs.txt"),
        "--baseline-version", "b1355", "--baseline-args", "-ngl 99 -cram 0 -c 65536 -kvu -np 4", "--date", "2026-11-06", *SRC, "--run", "3001"]
py(os.path.join(C, "make_info.py"), "perf", "--loom-jsonl", os.path.join(tmp, "loom.jsonl"), "--llama-jsonl", os.path.join(tmp, "llama.jsonl"),
   *PERF, "-o", os.path.join(tmp, "perf_code.json"))
py(os.path.join(C, "make_info.py"), "perf", "--loom-jsonl", os.path.join(F, "evidence", "loom.jsonl"), "--llama-jsonl", os.path.join(F, "evidence", "llama.jsonl"),
   *PERF, "-o", os.path.join(tmp, "perf_old.json"))
n = sum("decode_tps" in r for r in loom)
m = json.load(open(os.path.join(tmp, "perf_code.json")))["performance"]["session"]["metrics"]
dc = m.get("decode_code") or {}
want = sorted([130.0, 140.0, 150.0, 160.0][:n])
check("make_info perf: decode_code Loom value is the median of its sessions, like decode", dc.get("loom") == round(sorted(want)[len(want) // 2] if n % 2 else (want[n // 2 - 1] + want[n // 2]) / 2, 2)
      and sorted(dc.get("loom_runs") or []) == want, dc)
check("make_info perf: decode_code llama.cpp baseline from the same prompt's rows", dc.get("baseline") == 80.0, dc)
check("make_info perf: decode_code records its own acceptance (drafted Loom run)", dc.get("acceptance") is not None and dc["acceptance"] >= 0.5 and m["decode"].get("acceptance") == 0.4, (dc.get("acceptance"), m["decode"].get("acceptance")))
check("make_info perf: same sample count as decode", len(dc.get("loom_runs") or []) == len(m["decode"].get("loom_runs") or []), dc)
old = json.load(open(os.path.join(tmp, "perf_old.json")))["performance"]["session"]["metrics"]
check("make_info perf: rows without decode_tps_code give no decode_code metric", "decode_code" not in old, sorted(old))

# ---- make_info.py roofline_block: decode_code is a drafted short-decode row (verify passes x (1 + acceptance x depth))
sys.path.insert(0, C)
import card_lib as L  # noqa: E402
import make_info as MI  # noqa: E402


class R:
    DEVICES = {}
    DEVICE = "test"

    @staticmethod
    def ceilings(m, bw, flops, ctxs):
        return {rk: 100.0 for rk in set(L.ROOFLINE_METRIC.values())}

    @staticmethod
    def efficiency(m, rk, c, compute=None, tokens_per_pass=None):
        return 0.5

    @staticmethod
    def drafted_row_ceiling(m, rk, depth, acc, bw):
        assert rk == "decode_tps"
        return 100.0 * (1 + acc * depth)


facts = L.package_facts(L.load_package(os.path.join(F, "pkg")))
blk = MI.roofline_block(facts, {}, 0.5, R, 1e11, 1e13, {"script": "x"}, "x.gguf", {"decode": 0.4, "decode_code": 0.6})
rc = blk["metrics"].get("decode_code") or {}
check("roofline: decode_code ceiling = single-pass decode x (1 + 0.6 x depth 3), its own acceptance", rc.get("ceiling") == 280.0 and rc.get("tokens_per_pass") == 2.8
      and rc.get("acceptance") == 0.6 and rc.get("acceptance_from") == "session" and rc.get("single_pass") == 100.0, rc)
check("roofline: decode keeps its own ceiling", blk["metrics"]["decode"]["ceiling"] == 220.0, blk["metrics"]["decode"])
check("roofline: skipped when no session measured decode_code", "decode_code" not in MI.roofline_block(facts, {}, 0.5, R, 1e11, 1e13, {"script": "x"}, "x.gguf", {}, {"decode_code"})["metrics"])
check("refused_tokens' inverse map keeps decode_tps -> decode", {v: k for k, v in L.ROOFLINE_METRIC.items()}["decode_tps"] == "decode")

# ---- build + render: the row after the prose decode rows, plain number; absent on a card measured before it
roof = json.load(open(os.path.join(F, "evidence", "roofline.json")))
roof["roofline"]["metrics"]["decode_code"] = {"ceiling": 300.0, "efficiency": 0.5, "acceptance": 0.65, "acceptance_from": "session",
                                              "tokens_per_pass": 2.95, "single_pass": 101.7}
json.dump(roof, open(os.path.join(tmp, "roofline_code.json"), "w"))


def card(name, perf, roofline, cfg=None):
    d = os.path.join(tmp, name)
    shutil.copytree(os.path.join(F, "pkg"), d)
    if cfg:
        p = os.path.join(d, "llm_config.json")
        c = json.load(open(p))
        c["draft"].update(cfg)
        json.dump(c, open(p, "w"), indent=1)
    py(os.path.join(C, "make_info.py"), "build", d, "--repo", "loom-fun/ggml-org-Flint-loom", "--generator-commit", "0" * 40,
       "--memory-bytes", "67000000000", "--output", "flint", "--report", "generated", "--evidence", perf, roofline, "-o", os.path.join(d, "info.json"))
    py(os.path.join(C, "render_card.py"), d)
    return d, open(os.path.join(d, "README.md")).read()


d_code, md = card("code", os.path.join(tmp, "perf_code.json"), os.path.join(tmp, "roofline_code.json"))
lines = md.splitlines()
i32 = next(i for i, x in enumerate(lines) if x.startswith("| decode tok/s, 32k context |"))
row = lines[i32 + 1]
print("     rendered:", row)
loom_v = json.load(open(os.path.join(d_code, "info.json")))["devices"]["strix-halo"]["performance"]["sessions"][0]["metrics"]["decode_code"]["loom"]
check("render: decode_code row right after the prose decode rows, plain numbers, margin and roofline",
      row == f"| decode tok/s, code prompt | 80.0 | {loom_v:.1f} | {round((loom_v / 80 - 1) * 100):+d} % | 300.0 | {round(loom_v / 300 * 100)} % |", row)
check("render: rows legend explains decode_code", "streams4 = 4-stream aggregate decode; decode_code = decode of a code-generation prompt; drafting helps more on code. A margin" in md)
check("render: drafting line names decode_code", "Drafting, 1-stream rows (decode, decode_2k, decode_32k, decode_code, prefill):" in md)
check("render: roofline note names the code row's acceptance", "in the row's own session: decode of code 65 %" in md, [x for x in lines if "Roofline:" in x])
check("render --check passes on the card with the row", subprocess.run([sys.executable, "-I", os.path.join(C, "render_card.py"), "--check", d_code, os.path.join(d_code, "README.md")],
                                                                        capture_output=True, env=ENV).returncode == 0)
d_old, md_old = card("old", os.path.join(tmp, "perf_old.json"), os.path.join(F, "evidence", "roofline.json"))
check("render: no decode_code row, legend or drafting mention on a card measured before it",
      "code prompt" not in md_old and "decode_code" not in md_old and "Drafting, 1-stream rows (decode, decode_2k, decode_32k, prefill):" in md_old)

# ---- DSpark: the drafter's name
check("drafter_setting: dspark_inkling2 on the dflash path is DSpark", L.drafter_setting({"draft": {"kind": "dflash", "depth": 3, "dspark_inkling2": True}}, {}) == ("dspark", 3))
check("drafter_setting: a dspark-*.gguf drafter is DSpark", L.drafter_setting({"draft": {"kind": "dflash", "depth": 2, "gguf": "dspark-Inkling-2-Mini-Q8_0.gguf"}}, {}) == ("dspark", 2))
check("drafter_setting: plain DFlash unchanged", L.drafter_setting({"draft": {"kind": "dflash", "depth": 3, "gguf": "Flint-DFlash2-Q4_K_M.gguf"}}, {}) == ("dflash", 3))
check("METHOD names dspark DSpark", L.METHOD["dspark"] == "DSpark")
d_ds, md_ds = card("dspark", os.path.join(tmp, "perf_old.json"), os.path.join(F, "evidence", "roofline.json"), {"dspark_inkling2": True})
check("render: a rebuilt DSpark card names DSpark (feature row, methodology, tag), never DFlash for Loom",
      "| speculative decoding | ✅ | DSpark, depth 3, on by default" in md_ds and "Loom DSpark depth 3" in md_ds and "\n- dspark\n" in md_ds
      and "Loom DFlash" not in md_ds and "\n- dflash\n" not in md_ds, [x for x in md_ds.splitlines() if "Spark" in x or "Flash" in x])
shutil.copy(os.path.join(d_old, "info.json"), os.path.join(d_ds, "info.json"))   # an info.json built before the fix (method dflash)
py(os.path.join(C, "render_card.py"), d_ds)
check("render: a card built before the fix renders as it was built until make_info.py rebuilds it",
      open(os.path.join(d_ds, "README.md")).read() == md_old)
sys.exit(1 if bad else 0)
