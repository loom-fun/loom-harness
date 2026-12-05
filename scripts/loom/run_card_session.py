import argparse, copy, hashlib, json, os, subprocess, sys, time, requests

ap = argparse.ArgumentParser()
ap.add_argument("--session", type=int, required=True, choices=[1, 2, 3])
ap.add_argument("--preflight", action="store_true")
ap.add_argument("--smoke", action="store_true", help="End-to-end local GPU smoke test (continue-on-error, per-step output checks, single failure summary, timings discarded)")
ap.add_argument("--py", default=sys.executable)
ap.add_argument("--serve", default="loom-serve")
ap.add_argument("--scripts", default=os.environ.get("LOOM_BENCH_SCRIPTS"), required=not os.environ.get("LOOM_BENCH_SCRIPTS"))
ap.add_argument("--pkg", required=True)
ap.add_argument("--out", default="/tmp/s10_card")
ap.add_argument("--smoke-receipt", default="")
args = ap.parse_args()
s = args.session

PY = args.py
SERVE = args.serve
SCRIPTS = args.scripts
PKG = args.pkg
OUT = args.out
NONCE = f"card-s{s}-v1"
os.makedirs(OUT, exist_ok=True)

if args.preflight:
    for sc, fl in ((f"{SCRIPTS}/perf.py", "--seed"), (f"{SCRIPTS}/c4_steady.py", "--max-tokens")):
        r = subprocess.run([PY, sc, "--help"], capture_output=True, text=True)
        if r.returncode != 0 or fl not in (r.stdout + r.stderr):
            raise SystemExit(f"PREFLIGHT_FAIL {sc}: {(r.stderr or r.stdout)[-300:]}")
    sys.path.insert(0, SCRIPTS)
    from bench_common import acceptance_between, server_draft_counters, stream, thinking_extra
    assert isinstance(thinking_extra("off"), dict), "thinking_extra('off') check failed"
    assert os.path.isfile(f"{PKG}/model.json"), f"missing {PKG}/model.json"
    print(f"S10_B7CLONE_PREFLIGHT_PASS session={s} nonce={NONCE}", flush=True)
    sys.exit(0)

mj = json.load(open(f"{PKG}/model.json"))
model_id = mj.get("model", {}).get("id") or "Inkling-2-Mini"
mj_d0 = copy.deepcopy(mj)
for pr in (mj_d0.get("presets") or {}).values():
    if isinstance(pr, dict) and isinstance(pr.get("execution"), dict):
        pr["execution"]["draft_depth"] = 0
d0_path = f"{PKG}/model_d0_card_s{s}_tmp.json"
open(d0_path, "w").write(json.dumps(mj_d0, indent=2) + "\n")
mode_tag = "LOCAL_SMOKE (timings discarded!)" if args.smoke else "RIG3_TIMED"
print(f"S10 CARD COLD SESSION {s}/3 [{mode_tag}] (--pool_backing=fixed, nonce={NONCE}): pkg={PKG} model_id={model_id}", flush=True)

def start_serve(model_json, port):
    cmd = [
        SERVE, f"--model={model_json}", f"--listen=127.0.0.1:{port}", "--workers=8",
        "--device=amdgpu://?completion_spin_ns=4294967295", "--pool_backing=fixed",
    ]
    logf = open(f"{OUT}/serve_s{s}_{port}.log", "w")
    p = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT)
    url = f"http://127.0.0.1:{port}"
    t0 = time.time()
    while time.time() - t0 < 180:
        if p.poll() is not None:
            logf.close()
            raise RuntimeError(f"loom-serve exited early rc={p.returncode}: {open(f'{OUT}/serve_s{s}_{port}.log').read()[-500:]}")
        try:
            r = requests.get(f"{url}/v1/models", timeout=2)
            if r.status_code == 200:
                print(f"  ready {os.path.basename(model_json)} on :{port} in {time.time()-t0:.1f}s", flush=True)
                return p, url, logf
        except Exception:
            pass
        time.sleep(0.5)
    p.kill()
    raise RuntimeError(f"loom-serve timeout on :{port}")

def stop_serve(p, logf):
    p.terminate()
    try: p.wait(timeout=20)
    except subprocess.TimeoutExpired:
        p.kill(); p.wait(timeout=10)
    logf.close()
    time.sleep(2)

smoke_results = []  # list of {step, ok, rc, cmd, expected_file, err}

def verify_output_file(path, required_keys):
    if not os.path.isfile(path):
        return False, f"expected output file missing: {path}"
    rows = [json.loads(ln) for ln in open(path) if ln.strip().startswith("{")]
    if not rows:
        return False, f"expected output file has 0 JSON rows: {path}"
    missing = [k for k in required_keys if not any(k in r for r in rows)]
    if missing:
        return False, f"output file {path} missing keys {missing}"
    return True, ""

def run_step(label, cmd, expected_file, required_keys, save_stdout_json_to=None):
    t0 = time.time()
    r = subprocess.run(cmd, capture_output=True, text=True)
    dt = time.time() - t0
    lines = [l for l in r.stdout.splitlines() if l.strip().startswith("{")]
    if r.returncode == 0 and save_stdout_json_to and lines:
        with open(save_stdout_json_to, "w") as sf:
            sf.write(lines[-1] + "\n")
    err = ""
    ok = (r.returncode == 0)
    if not ok:
        tail = "\n".join((r.stderr or r.stdout).splitlines()[-6:])
        err = f"rc={r.returncode}: {tail}"
    else:
        fok, ferr = verify_output_file(expected_file, required_keys)
        if not fok:
            ok = False
            err = ferr
    smoke_results.append({"step": label, "ok": ok, "rc": r.returncode, "cmd": " ".join(cmd), "expected_file": expected_file, "err": err})
    print(f"  [{label}] {'PASS' if ok else 'FAIL'} {dt:.1f}s -> {lines[-1] if (ok and lines) else err[:240]}", flush=True)
    if not ok and not args.smoke:
        raise RuntimeError(f"{label} failed: {err}")

def run_decode_code(url, expected_file):
    t0 = time.time()
    label = f"s{s}:decode_code"
    try:
        sys.path.insert(0, SCRIPTS)
        from bench_common import acceptance_between, server_draft_counters, stream, thinking_extra
        CODE_PROMPT = ("Write a complete Python implementation of an LRU cache with get and put methods, type hints, "
                       "docstrings and unit tests. Output only Python code.")
        c0 = server_draft_counters(url)
        res = stream(url, model_id, [{"role": "user", "content": f"[{NONCE}] " + CODE_PROMPT}], 300, extra=thinking_extra("off"))
        c1 = server_draft_counters(url)
        assert res.get("status") == 200 and res.get("decode_tps"), f"decode_code failed: {res}"
        code_tps = round(float(res["decode_tps"]), 2)
        code_n = int(res["tokens"])
        code_acc = acceptance_between(c0, c1)
        code_row = {"label": f"s10_s{s}", "kind": "loom", "nonce": f"seed {NONCE}", "decode_tps_code": code_tps, "completion_tokens": {"decode_tps_code": [code_n]}}
        if code_acc is not None:
            code_row["acceptance"] = {"decode_tps_code": round(float(code_acc), 3)}
        with open(expected_file, "a") as cf:
            cf.write(json.dumps(code_row) + "\n")
        fok, ferr = verify_output_file(expected_file, ["decode_tps_code"])
        assert fok, ferr
        smoke_results.append({"step": label, "ok": True, "rc": 0, "cmd": "bench_common.stream(CODE_PROMPT)", "expected_file": expected_file, "err": ""})
        print(f"  [{label}] PASS {time.time()-t0:.1f}s ({code_n}/300 tok) -> {json.dumps(code_row)}", flush=True)
    except Exception as e:
        smoke_results.append({"step": label, "ok": False, "rc": 1, "cmd": "bench_common.stream(CODE_PROMPT)", "expected_file": expected_file, "err": str(e)})
        print(f"  [{label}] FAIL {time.time()-t0:.1f}s -> {e}", flush=True)
        if not args.smoke:
            raise

for fn in (f"perf_loom_s{s}.jsonl", f"c4_drafted_s{s}.jsonl", f"c4_undrafted_s{s}.jsonl"):
    fp = os.path.join(OUT, fn)
    if os.path.exists(fp): os.unlink(fp)

try:
    p, url, lf = start_serve(f"{PKG}/model.json", 18590 + s * 2)
    try:
        run_step(
            f"s{s}:perf_short",
            [PY, f"{SCRIPTS}/perf.py", url, f"s10_s{s}", "--kind", "loom", "--model", model_id,
             "--no-campaign", "--thinking", "off", "--seed", NONCE, "--log", f"{OUT}/perf_loom_s{s}.jsonl"],
            f"{OUT}/perf_loom_s{s}.jsonl",
            ["decode_tps", "decode_tps_2k", "prefill"],
        )
        run_decode_code(url, f"{OUT}/perf_loom_s{s}.jsonl")
        if not args.smoke:
            run_step(
                f"s{s}:perf_long",
                [PY, f"{SCRIPTS}/perf.py", url, f"s10_s{s}", "--kind", "loom", "--model", model_id,
                 "--long", "--no-campaign", "--thinking", "off", "--seed", f"{NONCE}-long", "--log", f"{OUT}/perf_loom_s{s}.jsonl"],
                f"{OUT}/perf_loom_s{s}.jsonl",
                ["decode_tps_32k", "prefill_long"],
            )
        run_step(
            f"s{s}:c4_drafted",
            [PY, f"{SCRIPTS}/c4_steady.py", url, "4", "--model", model_id,
             "--thinking", "off", "--max-tokens", "64" if args.smoke else "120",
             "--label", f"s10_s{s}"],
            f"{OUT}/c4_drafted_s{s}.jsonl",
            ["agg_tps"],
            save_stdout_json_to=f"{OUT}/c4_drafted_s{s}.jsonl",
        )
    finally:
        stop_serve(p, lf)
    p2, url2, lf2 = start_serve(d0_path, 18591 + s * 2)
    try:
        run_step(
            f"s{s}:c4_undrafted",
            [PY, f"{SCRIPTS}/c4_steady.py", url2, "4", "--model", model_id,
             "--thinking", "off", "--max-tokens", "64" if args.smoke else "120",
             "--label", f"s10_s{s}"],
            f"{OUT}/c4_undrafted_s{s}.jsonl",
            ["agg_tps"],
            save_stdout_json_to=f"{OUT}/c4_undrafted_s{s}.jsonl",
        )
    finally:
        stop_serve(p2, lf2)
finally:
    if os.path.exists(d0_path):
        os.unlink(d0_path)

if args.smoke:
    fails = [r for r in smoke_results if not r["ok"]]
    print(f"\n=== LOCAL SMOKE SUMMARY ({len(smoke_results) - len(fails)}/{len(smoke_results)} PASS) ===", flush=True)
    for r in smoke_results:
        print(f"  [{'PASS' if r['ok'] else 'FAIL'}] {r['step']} rc={r['rc']} file={r['expected_file']}" + (f"\n         cmd: {r['cmd']}\n         err: {r['err']}" if not r["ok"] else ""), flush=True)
    # Discard raw local timing files so local numbers are NEVER used on any card!
    for fn in (f"perf_loom_s{s}.jsonl", f"c4_drafted_s{s}.jsonl", f"c4_undrafted_s{s}.jsonl"):
        fp = os.path.join(OUT, fn)
        if os.path.exists(fp): os.unlink(fp)
    if fails:
        raise SystemExit(f"SMOKE_FAIL: {len(fails)} step(s) failed: " + "; ".join(f"{x['step']} ({x['err'][:120]})" for x in fails))
    script_sha = hashlib.sha256(open(os.path.abspath(__file__), "rb").read()).hexdigest()
    receipt = {
        "verdict": "LOCAL_CARD_SMOKE_PASS",
        "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "script": os.path.abspath(__file__),
        "script_sha256": script_sha,
        "numbers_discarded": True,
        "steps_passed": [r["step"] for r in smoke_results],
    }
    if args.smoke_receipt:
        os.makedirs(os.path.dirname(args.smoke_receipt), exist_ok=True)
        open(args.smoke_receipt, "w").write(json.dumps(receipt, indent=2) + "\n")
    print(f"LOCAL_CARD_SMOKE_PASS script_sha256={script_sha[:12]} numbers_discarded=True", flush=True)
else:
    print(f"S10_COLD_SESSION_{s}_DONE", flush=True)
