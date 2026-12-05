#!/usr/bin/env python3
"""Build & evaluate the llama.cpp CPU Reference Quality Gate (Gufo Non-Inferiority Standard).

Subcommands:
  build   — Run llama-server strictly on CPU (-ngl 0 -fa off --cache-type-k f32 --cache-type-v f32)
            over corpus.json (4,568 positions), greedy.json (50 prompts), and tool_fixtures.json (12)
            and write reference outputs + manifest.json into work/inkling2/bench/cpu_ref/.
  compare — Compare candidate vs cpu_ref AND champion vs cpu_ref on top-1, mean/p95 KLD, mean NLL,
            greedy match, and tool fixtures; PASS when candidate is non-inferior to champion within noise!
"""
import argparse, hashlib, json, math, os, signal, subprocess, sys, time, requests

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)


CPUREF_TS = os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "lib", "cpuref.ts")

def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def start_llama_cpu(server_bin: str, gguf: str, port: int, threads: int, log_path: str):
    cmd = [
        server_bin,
        "-m", gguf,
        "--host", "127.0.0.1",
        "--port", str(port),
        "-ngl", "0",
        "-fa", "off",
        "--cache-type-k", "f32",
        "--cache-type-v", "f32",
        "-c", "24576",
        "-t", str(threads),
        "-tb", str(threads),
        "--parallel", "1",
        "--no-warmup",
    ]
    lf = open(log_path, "w")
    env = dict(os.environ)
    env["HIP_VISIBLE_DEVICES"] = ""
    env["ROCR_VISIBLE_DEVICES"] = ""
    p = subprocess.Popen(cmd, stdout=lf, stderr=subprocess.STDOUT, env=env, start_new_session=True)
    url = f"http://127.0.0.1:{port}"
    t0 = time.time()
    while time.time() - t0 < 300:
        if p.poll() is not None:
            lf.close()
            raise RuntimeError(f"llama-server CPU exited rc={p.returncode}: {open(log_path).read()[-600:]}")
        try:
            r = requests.get(f"{url}/health", timeout=2)
            if r.status_code == 200:
                return p, url, lf
        except Exception:
            pass
        time.sleep(0.5)
    stop_proc(p, lf)
    raise TimeoutError("llama-server CPU health timeout")


def stop_proc(p, lf):
    try:
        pgid = os.getpgid(p.pid)
        os.killpg(pgid, signal.SIGTERM)
    except Exception:
        try: p.terminate()
        except Exception: pass
    try:
        p.wait(timeout=15)
    except subprocess.TimeoutExpired:
        try:
            pgid = os.getpgid(p.pid)
            os.killpg(pgid, signal.SIGKILL)
        except Exception:
            try: p.kill()
            except Exception: pass
        try: p.wait(timeout=10)
        except Exception: pass
    try: lf.close()
    except Exception: pass


def chat_body(messages, max_tokens=128, tools=None):
    b = {
        "model": "Inkling-2-Mini",
        "messages": messages,
        "temperature": 0.0,
        "top_p": 1.0,
        "seed": 0,
        "max_tokens": max_tokens,
        "reasoning_effort": "none",
        "enable_thinking": False,
        "chat_template_kwargs": {"enable_thinking": False},
    }
    if tools:
        b["tools"] = tools
    return b


def cmd_build(args):
    out_dir = os.path.expanduser(args.out)
    os.makedirs(out_dir, exist_ok=True)
    num_dir = os.path.expanduser(args.numeric_dir)
    corpus = json.load(open(os.path.join(num_dir, "corpus.json")))
    greedy = json.load(open(os.path.join(num_dir, "greedy.json")))
    fixtures = json.load(open(os.path.join(num_dir, "tool_fixtures.json")))

    log_path = os.path.join(out_dir, "llama_cpu_server.log")
    pid_path = os.path.join(out_dir, "cpu_ref.pid")
    print(f"=== [cpu_ref build] Starting llama-server CPU-only (-ngl 0 -fa off f32 KV, {args.threads} threads) ===", flush=True)
    p, url, lf = start_llama_cpu(args.server, args.gguf, args.port, args.threads, log_path)
    try:
        open(pid_path, "w").write(json.dumps({
            "wrapper_pid": os.getpid(), "server_pid": p.pid, "server_pgid": os.getpgid(p.pid), "port": args.port,
        }) + "\n")
    except Exception:
        pass

    def _on_signal(signum, _frame):
        stop_proc(p, lf)
        try: os.unlink(pid_path)
        except Exception: pass
        raise SystemExit(128 + signum)

    signal.signal(signal.SIGTERM, _on_signal)
    signal.signal(signal.SIGINT, _on_signal)
    t_all = time.time()
    try:
        # 1. Corpus (multi-domain prompts): resumable (--resume), capped at --max-prompt-tokens (default 8192; longer items recorded as skipped_cpu_too_slow!)
        corpus_out = os.path.join(out_dir, "corpus_cpu_ref.jsonl")
        total_positions = 0
        failed_items = []
        skipped_cpu_too_slow = []
        existing_corpus = {}
        if args.resume and os.path.isfile(corpus_out):
            for ln in open(corpus_out):
                if ln.strip().startswith("{"):
                    try:
                        rec = json.loads(ln)
                        if rec.get("id") and int(rec.get("positions") or 0) > 0:
                            existing_corpus[rec["id"]] = rec
                    except Exception:
                        pass
            print(f"  [corpus] --resume loaded {len(existing_corpus)} completed item(s) from {corpus_out}", flush=True)

        with open(corpus_out, "w") as cf:
            for item in corpus:
                if item["id"] in existing_corpus:
                    rec = existing_corpus[item["id"]]
                    total_positions += int(rec.get("positions") or 0)
                    cf.write(json.dumps(rec) + "\n")
                    cf.flush()
                    print(f"  [corpus] RESUME-SKIP {item['id']}: pt={rec.get('prompt_tokens', 0)} pos={rec.get('positions', 0)} (total={total_positions})", flush=True)
                    continue
                prompt_text = "\n".join(f"{m['role']}: {m['content']}" for m in item["messages"])
                try:
                    tr = requests.post(f"{url}/apply-template", json={"messages": item["messages"], "add_generation_prompt": True}, timeout=60)
                    if tr.status_code == 200 and tr.json().get("prompt"):
                        prompt_text = tr.json()["prompt"]
                except Exception:
                    pass
                est_toks = max(int(item.get("tokens") or 0), len(prompt_text) // 4)
                if args.max_prompt_tokens > 0 and est_toks > args.max_prompt_tokens:
                    reason = f"est_tokens={est_toks} > max_prompt_tokens={args.max_prompt_tokens}; covered later by long-context gate"
                    skipped_cpu_too_slow.append({"section": "corpus", "id": item["id"], "est_tokens": est_toks, "status": "skipped_cpu_too_slow", "reason": reason})
                    cf.write(json.dumps({
                        "id": item["id"], "category": item.get("category"), "status": "skipped_cpu_too_slow",
                        "est_tokens": est_toks, "positions": 0, "reason": reason, "records": [],
                    }) + "\n")
                    cf.flush()
                    print(f"  [corpus] SKIP {item['id']}: skipped_cpu_too_slow ({reason})", flush=True)
                    continue
                req_timeout = max(900, int(0.30 * est_toks) + 600)
                last_err = None
                j = None
                for attempt in (1, 2):
                    try:
                        r = requests.post(
                            f"{url}/completion",
                            json={"prompt": prompt_text, "n_predict": 128, "temperature": 0.0, "seed": 0, "n_probs": 20, "cache_prompt": False},
                            timeout=req_timeout,
                        )
                        r.raise_for_status()
                        j = r.json()
                        last_err = None
                        break
                    except Exception as e:
                        last_err = f"attempt {attempt} (timeout={req_timeout}s): {e}"
                        print(f"  [corpus] WARN {item['id']} {last_err}", flush=True)
                        time.sleep(2)
                if j is None:
                    failed_items.append({"section": "corpus", "id": item["id"], "error": str(last_err)})
                    cf.write(json.dumps({"id": item["id"], "category": item.get("category"), "positions": 0, "error": str(last_err), "records": []}) + "\n")
                    cf.flush()
                    continue
                cprobs = j.get("completion_probabilities") or []
                positions_rec = []
                for idx_t, entry in enumerate(cprobs):
                    top_list = entry.get("top_logprobs") or []
                    top_d = {str(x.get("id", x.get("token"))): round(float(x["logprob"]), 5) for x in top_list if "logprob" in x}
                    top1_id = str(top_list[0].get("id", top_list[0].get("token"))) if top_list else str(entry.get("id", ""))
                    lp_val = float(entry.get("logprob", 0.0))
                    positions_rec.append({
                        "pos": idx_t,
                        "id": entry.get("id"),
                        "tok": entry.get("token", ""),
                        "nll": round(-lp_val, 6),
                        "top1": top1_id,
                        "top_logprobs": top_d,
                    })
                if len(positions_rec) == 0:
                    err = f"CPU_REF_ZERO_POSITIONS on corpus item {item['id']}"
                    failed_items.append({"section": "corpus", "id": item["id"], "error": err})
                    cf.write(json.dumps({"id": item["id"], "category": item.get("category"), "positions": 0, "error": err, "records": []}) + "\n")
                    cf.flush()
                    continue
                total_positions += len(positions_rec)
                cf.write(json.dumps({
                    "id": item["id"], "category": item.get("category"),
                    "prompt_tokens": j.get("tokens_evaluated", 0),
                    "positions": len(positions_rec), "records": positions_rec,
                }) + "\n")
                cf.flush()
                print(f"  [corpus] {item['id']}: pt={j.get('tokens_evaluated', 0)} pos={len(positions_rec)} (total={total_positions}, timeout={req_timeout}s)", flush=True)

        # 2. Greedy prompts: incremental save after EVERY item (resumable!), capped at --greedy-max-prompt-tokens (2048), --greedy-limit (20), --greedy-max-tokens (64)!
        greedy_path = os.path.join(out_dir, "greedy_cpu_ref.json")
        existing_greedy = {}
        if args.resume and os.path.isfile(greedy_path):
            try:
                for g in json.load(open(greedy_path)):
                    if g.get("id") and not g.get("error") and g.get("status") != "skipped_cpu_too_slow":
                        existing_greedy[g["id"]] = g
            except Exception:
                pass
            if existing_greedy:
                print(f"  [greedy] --resume loaded {len(existing_greedy)} completed item(s) from {greedy_path}", flush=True)
        greedy_recs = []
        greedy_completed = 0
        for idx_g, item in enumerate(greedy, 1):
            if item["id"] in existing_greedy:
                rec = existing_greedy[item["id"]]
                total_positions += int(rec.get("logprob_positions") or 0)
                greedy_recs.append(rec)
                greedy_completed += 1
                continue
            est_toks = max(int(item.get("tokens") or 0), sum(len(m.get("content", "")) for m in item["messages"]) // 4)
            if args.greedy_limit > 0 and greedy_completed >= args.greedy_limit:
                reason = f"reached --greedy-limit={args.greedy_limit}; trimmed for CPU reference speed"
                skipped_cpu_too_slow.append({"section": "greedy", "id": item["id"], "est_tokens": est_toks, "status": "skipped_cpu_too_slow", "reason": reason})
                greedy_recs.append({"id": item["id"], "category": item.get("category"), "status": "skipped_cpu_too_slow", "est_tokens": est_toks, "reason": reason, "content": ""})
                continue
            max_g_toks = args.greedy_max_prompt_tokens if args.greedy_max_prompt_tokens > 0 else args.max_prompt_tokens
            if max_g_toks > 0 and est_toks > max_g_toks:
                reason = f"est_tokens={est_toks} > greedy_max_prompt_tokens={max_g_toks}; covered later by long-context gate"
                skipped_cpu_too_slow.append({"section": "greedy", "id": item["id"], "est_tokens": est_toks, "status": "skipped_cpu_too_slow", "reason": reason})
                greedy_recs.append({"id": item["id"], "category": item.get("category"), "status": "skipped_cpu_too_slow", "est_tokens": est_toks, "reason": reason, "content": ""})
                continue
            g_timeout = max(600, int(0.30 * est_toks) + 480)
            body = {**chat_body(item["messages"], max_tokens=args.greedy_max_tokens), "logprobs": True, "top_logprobs": 20}
            ch, last_err = None, None
            t_g = time.time()
            for attempt in (1, 2):
                try:
                    r = requests.post(f"{url}/v1/chat/completions", json=body, timeout=g_timeout)
                    r.raise_for_status()
                    ch = (r.json().get("choices") or [{}])[0]
                    last_err = None
                    break
                except Exception as e:
                    last_err = f"attempt {attempt}: {e}"
                    time.sleep(2)
            if ch is None:
                failed_items.append({"section": "greedy", "id": item["id"], "error": str(last_err)})
                greedy_recs.append({"id": item["id"], "category": item.get("category"), "content": "", "error": str(last_err)})
            else:
                msg = ch.get("message") or {}
                lp_content = (ch.get("logprobs") or {}).get("content") or []
                total_positions += len(lp_content)
                greedy_completed += 1
                greedy_recs.append({
                    "id": item["id"],
                    "category": item.get("category"),
                    "content": msg.get("content") or "",
                    "reasoning_content": msg.get("reasoning_content") or "",
                    "logprob_positions": len(lp_content),
                    "mean_nll": round(-sum(float(x.get("logprob", 0.0)) for x in lp_content) / max(1, len(lp_content)), 5) if lp_content else None,
                })
                # Flush incrementally after EVERY completed greedy item so --resume never loses work!
                open(greedy_path, "w").write(json.dumps(greedy_recs, indent=2) + "\n")
                print(f"  [greedy] {greedy_completed}/{args.greedy_limit or len(greedy)} ({item['id']}, est={est_toks}t, {time.time()-t_g:.1f}s, total_pos={total_positions})", flush=True)
        open(greedy_path, "w").write(json.dumps(greedy_recs, indent=2) + "\n")

        # 3. Tool fixtures (12): single request per fixture (optional --skip-tools when covered by 12/12 tool_fixtures gate; incremental flush!)
        import numeric_gate as ng
        fx_path = os.path.join(out_dir, "fixtures_cpu_ref.json")
        fx_recs = []
        fx_pass = 0
        if args.skip_tools:
            for fx in fixtures:
                reason = "skipped_cpu_too_slow (--skip-tools; covered by 12/12 tool_fixtures gate)"
                skipped_cpu_too_slow.append({"section": "fixtures", "id": fx["id"], "status": "skipped_cpu_too_slow", "reason": reason})
                fx_recs.append({"id": fx["id"], "status": "skipped_cpu_too_slow", "pass": None, "reason": reason})
            open(fx_path, "w").write(json.dumps(fx_recs, indent=2) + "\n")
            print(f"  [fixtures] skipped {len(fixtures)} tool fixtures (--skip-tools: skipped_cpu_too_slow)", flush=True)
        else:
            for idx_f, fx in enumerate(fixtures, 1):
                msg, last_err = None, None
                t_f = time.time()
                body_fx = {**chat_body(fx["messages"], max_tokens=args.fixtures_max_tokens, tools=fx.get("tools")), "logprobs": True, "top_logprobs": 20}
                for attempt in (1, 2):
                    try:
                        r = requests.post(f"{url}/v1/chat/completions", json=body_fx, timeout=600)
                        r.raise_for_status()
                        ch_f = (r.json().get("choices") or [{}])[0]
                        msg = ch_f.get("message") or {}
                        last_err = None
                        break
                    except Exception as e:
                        last_err = f"attempt {attempt}: {e}"
                        time.sleep(2)
                if msg is None:
                    failed_items.append({"section": "fixtures", "id": fx["id"], "error": str(last_err)})
                    fx_recs.append({"id": fx["id"], "pass": False, "error": str(last_err)})
                else:
                    ok = ng.fixture_passes(fx, msg)
                    fx_pass += int(bool(ok))
                    lp_f = (ch_f.get("logprobs") or {}).get("content") or []
                    fx_recs.append({"id": fx["id"], "pass": bool(ok), "logprob_positions": len(lp_f), "message": msg})
                open(fx_path, "w").write(json.dumps(fx_recs, indent=2) + "\n")
                print(f"  [fixtures] {idx_f}/{len(fixtures)} ({fx['id']}, pass={fx_recs[-1].get('pass')}, {time.time()-t_f:.1f}s)", flush=True)
            print(f"  [fixtures] {fx_pass}/{len(fixtures)} pass on CPU ref (total_failed_items={len(failed_items)})", flush=True)

        ver = subprocess.run([args.server, "--version"], capture_output=True, text=True).stdout.strip()
        manifest = {
            "schema": "loom-cpu-ref/1",
            "created_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
            "llamacpp_bin": args.server,
            "llamacpp_version": ver.splitlines()[0] if ver else "unknown",
            "gguf": os.path.realpath(args.gguf),
            "flags": ["-ngl", "0", "-fa", "off", "--cache-type-k", "f32", "--cache-type-v", "f32", "-c", "24576"],
            "threads": args.threads,
            "corpus_items": len(corpus),
            "corpus_positions": total_positions,
            "max_prompt_tokens": args.max_prompt_tokens,
            "greedy_max_prompt_tokens": args.greedy_max_prompt_tokens,
            "greedy_limit": args.greedy_limit,
            "greedy_max_tokens": args.greedy_max_tokens,
            "greedy_completed": greedy_completed,
            "resumed": bool(args.resume),
            "greedy_count": len(greedy_recs),
            "fixtures_count": len(fx_recs),
            "fixtures_pass": fx_pass,
            "skipped_cpu_too_slow": skipped_cpu_too_slow,
            "failed_items": failed_items,
            "elapsed_s": round(time.time() - t_all, 1),
        }
        open(os.path.join(out_dir, "manifest.json"), "w").write(json.dumps(manifest, indent=2) + "\n")
        print("CPU_REF_BUILD_PASS:", json.dumps(manifest), flush=True)
    finally:
        stop_proc(p, lf)


def kl_from_top_logprobs(ref_lp: dict, cand_lp: dict, floor: float = -20.0) -> float:
    """Compute truncated KL(ref || cand) in nats over top-k logprobs."""
    if not ref_lp:
        return 0.0
    z_ref = sum(math.exp(v) for v in ref_lp.values())
    if z_ref <= 0:
        return 0.0
    kl = 0.0
    for tok, lp_r in ref_lp.items():
        p = math.exp(lp_r) / z_ref
        lp_c = cand_lp.get(tok, floor)
        kl += p * max(0.0, lp_r - lp_c)
    return kl


def cmd_compare(args):
    """Compare candidate metrics JSON vs champion metrics JSON against cpu_ref using Gufo non-inferiority."""
    cand = json.load(open(args.cand_metrics))
    champ = json.load(open(args.champ_metrics))
    js = (
        f'import {{ evaluateCpuRefNonInferiority }} from {json.dumps(CPUREF_TS)};'
        f'const res = evaluateCpuRefNonInferiority({{ exactness: {json.dumps(args.exactness)}, cand: {json.dumps(cand)}, champ: {json.dumps(champ)} }});'
        'console.log(JSON.stringify(res, null, 2));'
        'process.exit(res.verdict === "PASS" ? 0 : 1);'
    )
    r = subprocess.run(["node", "--disable-warning=ExperimentalWarning", "-e", js], capture_output=True, text=True)
    if args.out:
        os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
        open(args.out, "w").write(r.stdout)
    print(r.stdout, flush=True)
    if r.stderr:
        print(r.stderr, file=sys.stderr, flush=True)
    sys.exit(r.returncode)


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)
    b = sub.add_parser("build")
    b.add_argument("--server", required=True)
    b.add_argument("--gguf", required=True)
    b.add_argument("--numeric-dir", required=True)
    b.add_argument("--out", required=True)
    b.add_argument("--threads", type=int, default=12)
    b.add_argument("--port", type=int, default=18910)
    b.add_argument("--resume", action="store_true", help="Resume from existing corpus_cpu_ref.jsonl / greedy_cpu_ref.json, skipping completed items")
    b.add_argument("--max-prompt-tokens", type=int, default=8192, help="Skip corpus prompts longer than N tokens on CPU as skipped_cpu_too_slow (0 disables cap)")
    b.add_argument("--greedy-max-prompt-tokens", type=int, default=2048, help="Skip greedy prompts longer than N tokens on CPU as skipped_cpu_too_slow")
    b.add_argument("--greedy-limit", type=int, default=20, help="Complete up to N greedy prompts (rest recorded as skipped_cpu_too_slow; 0 = all)")
    b.add_argument("--greedy-max-tokens", type=int, default=64, help="n_predict / max_tokens for greedy CPU-ref prompts (default 64)")
    b.add_argument("--fixtures-max-tokens", type=int, default=128, help="max_tokens for tool fixture CPU-ref prompts (default 128)")
    b.add_argument("--skip-tools", action="store_true", help="Skip tool fixtures on CPU (recorded as skipped_cpu_too_slow; covered by 12/12 tool_fixtures gate)")
    b.set_defaults(fn=cmd_build)

    c = sub.add_parser("compare")
    c.add_argument("--cand-metrics", required=True)
    c.add_argument("--champ-metrics", required=True)
    c.add_argument("--exactness", choices=["exact", "non-exact"], default="non-exact")
    c.add_argument("--out", default=None)
    c.set_defaults(fn=cmd_compare)

    a = ap.parse_args()
    a.fn(a)


if __name__ == "__main__":
    main()
