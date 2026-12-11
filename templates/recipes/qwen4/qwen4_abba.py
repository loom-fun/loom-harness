#!/usr/bin/env python3
"""Paired A/B (ABBA) of a candidate package against the champion for loom_submit's bench step (docs/submit.md).

One shared, parameterized copy of the qwen4 lanes' per-candidate ABBA wrappers. It keeps their measurement procedure:
a discarded warm-up leg on the champion that covers every row type, then legs in ABBA order (2 pairs: A B B A; 3
pairs: A B B A A B), each leg a fresh loom-serve with the pinned loom-benchmark perf.py (prose short/2k, --long 32k,
--structured-only code/math/tool, each greedy and sampled) and c4_steady.py (4 streams, greedy and sampled), a
foreign-GPU-process guard before the first leg, and a short cooldown after each leg.

After each pair it prints the contract line
    LOOM_PAIR {"order":"AB"|"BA","champion":{metric:value,...},"candidate":{...}}
and at the end writes OUT/summary.json (legs, pairs and per-metric pair deltas) for people and the shadow replay.

Exit codes: 0 done; 1 the candidate arm failed (its server died or a benchmark failed); 2 the champion arm failed;
96 foreign GPU processes did not go away (box-run's "refused: foreign GPU processes").

--replay DIR re-reads the per-leg logs of an earlier run (OUT of that run) and prints its pairs again without serving
anything; the tests use it with recorded outputs.
"""

import argparse
import json
import os
import shlex
import subprocess
import sys
import time
import urllib.request

FOREIGN = {"loom-serve", "loom-serve.exe", "loom-benchmark", "llama-server", "llama-server.exe", "llama-bench", "llama-bench.exe"}
# (file tag, script, extra perf.py arguments, metric suffix); "c4" runs c4_steady.py instead of perf.py.
SUITES = {
    "prose": [("prose_g", "f4", [], ""), ("prose_s", "f4", ["--sampling", "{sampling}"], "_sampled")],
    "long": [("long_g", "f4", ["--long"], ""), ("long_s", "f4", ["--long", "--sampling", "{sampling}"], "_sampled")],
    "struct": [("struct_g", "st", ["--structured-only"], ""), ("struct_s", "st", ["--structured-only", "--sampling", "{sampling}"], "_sampled")],
    "c4": [("c4_g", "c4", [], ""), ("c4_s", "c4", ["--sampling", "{sampling}"], "_sampled")],
}
SHORT_PREFILL = (1000, 2000)
LONG_PREFILL = (8000, 16000, 32000)


class ArmFailed(Exception):
    pass


def log(msg):
    print(msg, flush=True)


def pkg_of(d):
    """A staged dir holds the package under pkg/; a package dir is used as is."""
    return os.path.join(d, "pkg") if os.path.isdir(os.path.join(d, "pkg")) else d


def leg_order(pairs, offset):
    """Legs (name, arm) in ABBA order continuing across looks: global pair i is AB when i is even, BA when odd."""
    legs = []
    for i in range(offset, offset + pairs):
        n = i + 1
        legs += [(f"A{n}", "A"), (f"B{n}", "B")] if i % 2 == 0 else [(f"B{n}", "B"), (f"A{n}", "A")]
    return legs


def last_json(path):
    """The last JSON object line of a file (perf.py appends one per run), or {}."""
    if not os.path.exists(path):
        return {}
    out = {}
    with open(path, encoding="utf-8", errors="replace") as f:
        for line in f:
            line = line.strip()
            if line.startswith("{"):
                try:
                    out = json.loads(line)
                except ValueError:
                    pass
    return out


def size_name(n):
    return f"{n // 1000}k" if n % 1000 == 0 else str(n)


def leg_metrics(out_dir, leg, suites):
    """The metrics of one leg from its per-run logs, named decode_tps_{short,2k,32k,code,math,tool}[_sampled],
    prefill_tps_{1k,2k,8k,16k,32k}, c4_agg_tps[_sampled]. Not "_s": the harness reads a trailing _s as seconds
    (lower is better)."""
    m = {}
    for suite in suites:
        for tag, kind, _extra, sfx in SUITES[suite]:
            j = last_json(os.path.join(out_dir, f"{leg}_{tag}.jsonl"))
            if kind == "c4":
                if isinstance(j.get("agg_tps"), (int, float)):
                    m[f"c4_agg_tps{sfx}"] = float(j["agg_tps"])
                continue
            for src, dst in (("decode_tps", "decode_tps_short"), ("decode_tps_2k", "decode_tps_2k"), ("decode_tps_32k", "decode_tps_32k"),
                             ("decode_tps_code", "decode_tps_code"), ("decode_tps_math", "decode_tps_math"), ("decode_tps_tool", "decode_tps_tool")):
                if isinstance(j.get(src), (int, float)):
                    m[dst + sfx] = float(j[src])
            for key, sizes in (("prefill", SHORT_PREFILL), ("prefill_long", LONG_PREFILL)):
                for i, row in enumerate(j.get(key) or []):
                    if isinstance(row, dict) and isinstance(row.get("prefill_tps"), (int, float)):
                        n = sizes[i] if i < len(sizes) else int(row.get("prompt_tokens") or 0)
                        m[f"prefill_tps_{size_name(n)}{sfx}"] = float(row["prefill_tps"])
    return m


def pair_line(order, champ, cand):
    keys = sorted(set(champ) & set(cand))
    return "LOOM_PAIR " + json.dumps({"order": order, "champion": {k: champ[k] for k in keys}, "candidate": {k: cand[k] for k in keys}}, separators=(",", ":"))


def summarize(out_dir, legs, pairs_done):
    rows = {}
    for p in pairs_done:
        for k in sorted(set(p["champion"]) & set(p["candidate"])):
            r = rows.setdefault(k, {"base": [], "cand": [], "pair_pcts": []})
            a, b = p["champion"][k], p["candidate"][k]
            r["base"].append(a)
            r["cand"].append(b)
            r["pair_pcts"].append(round((b / a - 1.0) * 100.0, 2) if a else None)
    for r in rows.values():
        ok = [x for x in r["pair_pcts"] if x is not None]
        r["delta_pct"] = round(sum(ok) / len(ok), 2) if ok else None
    summary = {"legs": legs, "pairs": pairs_done, "rows": rows}
    with open(os.path.join(out_dir, "summary.json"), "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2)
    return summary


def pairs_of(order, legs_out):
    """LOOM_PAIR lines for the pairs whose two legs have metrics, in order."""
    done = []
    for i in range(0, len(order) - 1, 2):
        (l1, a1), (l2, _a2) = order[i], order[i + 1]
        m1, m2 = legs_out.get(l1), legs_out.get(l2)
        if m1 is None or m2 is None:
            break
        champ, cand = (m1, m2) if a1 == "A" else (m2, m1)
        o = "AB" if a1 == "A" else "BA"
        done.append({"order": o, "champion": champ, "candidate": cand})
    return done


# --- serving and running ------------------------------------------------------------------------------------------


def foreign_procs():
    if os.name == "nt":
        try:
            out = subprocess.run(["tasklist", "/FO", "CSV", "/NH"], capture_output=True, text=True, check=False).stdout
        except OSError:
            return []
        return [ln for ln in out.splitlines() if ln.split(",")[0].strip('"').lower() in FOREIGN]
    found = []
    me = os.getpid()
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or int(pid) == me:
            continue
        try:
            with open(f"/proc/{pid}/comm") as f:
                comm = f.read().strip()
        except OSError:
            continue
        if comm in FOREIGN:
            found.append(f"{pid} {comm}")
    return found


def guard(max_wait_s):
    """Back off 5 min at a time while another GPU server or benchmark runs, up to max_wait_s (the lanes' guard)."""
    waited = 0
    while True:
        procs = foreign_procs()
        if not procs:
            return
        if waited >= max_wait_s:
            log(f"ABORT: foreign GPU process still running after {waited}s: {procs[:5]}")
            sys.exit(96)
        log(f"[guard {time.strftime('%H:%M:%S')}] foreign GPU process; backing off 300s (waited={waited}s): {procs[:5]}")
        time.sleep(300)
        waited += 300


def http_json(url, timeout=5):
    with urllib.request.urlopen(url, timeout=timeout) as r:
        return json.loads(r.read().decode("utf-8"))


def start_server(a, pkg, leg, env):
    logf = open(os.path.join(a.out, f"srv_{leg}.log"), "w", encoding="utf-8")
    cmd = [a.loom_serve, f"--model={pkg}", f"--preset={a.preset}", f"--device={a.device}", f"--pool_backing={a.pool_backing}", f"--listen=127.0.0.1:{a.port}", *shlex.split(a.extra_srv_args)]
    p = subprocess.Popen(cmd, stdout=logf, stderr=subprocess.STDOUT, env=env)
    for _ in range(a.ready_s):
        try:
            d = http_json(f"http://127.0.0.1:{a.port}/v1/models", timeout=3)
            if d.get("data"):
                return p, logf, d["data"][0]["id"]
        except Exception:
            pass
        if p.poll() is not None:
            break
        time.sleep(1)
    stop_server(p, logf, 0)
    with open(os.path.join(a.out, f"srv_{leg}.log"), encoding="utf-8", errors="replace") as f:
        tail = f.read().splitlines()[-40:]
    raise ArmFailed(f"loom-serve for {leg} {'died' if p.poll() is not None else f'not ready after {a.ready_s}s'}:\n" + "\n".join(tail))


def stop_server(p, logf, cooldown_s):
    if p.poll() is None:
        p.terminate()
        try:
            p.wait(timeout=30)
        except subprocess.TimeoutExpired:
            p.kill()
            p.wait()
    logf.close()
    time.sleep(cooldown_s)


def run_leg(a, leg, pkg, env, suites, dry):
    log(f"=== LEG {leg} ({pkg}) {time.strftime('%H:%M:%S')} ===")
    p, logf, mid = start_server(a, pkg, leg, env)
    url = f"http://127.0.0.1:{a.port}"
    scripts = {"f4": os.path.join(a.skills_root, "skills_f47044f9", "skills", "loom-benchmark", "scripts", "perf.py"),
               "st": os.path.join(a.skills_root, "skills_structured_row", "skills", "loom-benchmark", "scripts", "perf.py"),
               "c4": os.path.join(a.skills_root, "skills_f47044f9", "skills", "loom-benchmark", "scripts", "c4_steady.py")}
    try:
        with open(os.path.join(a.out, f"{leg}_runs.log"), "a", encoding="utf-8") as runs:
            for suite in suites:
                if dry and suite == "long":
                    continue
                for tag, kind, extra, _sfx in SUITES[suite]:
                    extra = [x.replace("{sampling}", a.sampling) for x in extra]
                    jl = os.path.join(a.out, f"{leg}_{tag}.jsonl")
                    if os.path.exists(jl):
                        os.remove(jl)
                    if kind == "c4":
                        cmd = [a.python, scripts["c4"], "--kind", "loom", "--model", mid, *extra, url, "4"]
                        r = subprocess.run(cmd, capture_output=True, text=True)
                        runs.write(r.stdout + r.stderr)
                        with open(jl, "w", encoding="utf-8") as f:
                            f.writelines(ln + "\n" for ln in r.stdout.splitlines() if ln.startswith("{"))
                    else:
                        cmd = [a.python, scripts[kind], "--kind", "loom", "--model", mid, "--no-campaign", "--log", jl, *extra, url, f"{leg}_{tag}"]
                        r = subprocess.run(cmd, stdout=runs, stderr=subprocess.STDOUT)
                    if r.returncode != 0:
                        raise ArmFailed(f"{os.path.basename(cmd[1])} {tag} failed on {leg} (exit {r.returncode}); see {leg}_runs.log")
    finally:
        stop_server(p, logf, a.cooldown_s)
    m = leg_metrics(a.out, leg, suites)
    log(f"  [{leg}] " + " ".join(f"{k}={v:.2f}" for k, v in sorted(m.items())))
    return m


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--champion", help="the champion's staged dir (or package dir)")
    ap.add_argument("--candidate", help="the candidate's staged dir (or package dir)")
    ap.add_argument("--out", required=True)
    ap.add_argument("--pairs", type=int, default=2)
    ap.add_argument("--offset", type=int, default=0, help="pairs already measured in earlier looks (ABBA order continues)")
    ap.add_argument("--warmup", type=int, default=1, help="discarded warm-up legs on the champion before the first pair")
    ap.add_argument("--python", default=sys.executable)
    ap.add_argument("--loom-serve", default="loom-serve")
    ap.add_argument("--skills-root", default=os.environ.get("QWEN4_SKILLS_ROOT", ""), help="holds skills_f47044f9/ and skills_structured_row/ (the pinned loom-benchmark)")
    ap.add_argument("--preset", default="vision-mtp-128k")
    ap.add_argument("--device", default="amdgpu://?completion_spin_ns=4294967295")
    ap.add_argument("--pool-backing", default="fixed")
    ap.add_argument("--port", type=int, default=18098)
    ap.add_argument("--extra-srv-args", default="")
    ap.add_argument("--cand-env", action="append", default=[], help="K=V for the candidate's server only (knob candidates)")
    ap.add_argument("knobs", nargs="*", help="more K=V for the candidate's server only (the recipe's {candEnv})")
    ap.add_argument("--suites", default="prose,long,struct,c4")
    ap.add_argument("--sampling", default="t1_p0.95_k20")
    ap.add_argument("--cooldown-s", type=float, default=8)
    ap.add_argument("--ready-s", type=int, default=240)
    ap.add_argument("--foreign-wait-s", type=int, default=2700)
    ap.add_argument("--dry-run", action="store_true", help="one warm-up leg without --long, every other row parsed")
    ap.add_argument("--replay", action="store_true", help="re-read OUT's per-leg logs, serve nothing")
    a = ap.parse_args(argv)
    suites = [s for s in a.suites.split(",") if s]
    unknown = [s for s in suites if s not in SUITES]
    if unknown:
        ap.error(f"unknown suites {unknown}; known: {sorted(SUITES)}")
    os.makedirs(a.out, exist_ok=True)
    order = leg_order(a.pairs, a.offset)

    if a.replay:
        legs = {leg: leg_metrics(a.out, leg, suites) for leg, _ in order}
        legs = {k: v for k, v in legs.items() if v}
        done = pairs_of(order, legs)
        for p in done:
            print(pair_line(p["order"], p["champion"], p["candidate"]), flush=True)
        summarize(a.out, legs, done)
        return 0 if done else 1

    if not (a.champion and a.candidate and a.skills_root):
        ap.error("--champion, --candidate and --skills-root (or QWEN4_SKILLS_ROOT) are required")
    champ, cand = pkg_of(a.champion), pkg_of(a.candidate)
    env_a = dict(os.environ)
    bad = [kv for kv in a.cand_env + a.knobs if "=" not in kv]
    if bad:
        ap.error(f"candidate env knobs must be K=V: {bad}")
    env_b = dict(os.environ, **dict(kv.split("=", 1) for kv in a.cand_env + a.knobs))
    log(f"QWEN4 ABBA: {a.pairs} pair(s) from offset {a.offset}, warm-up {a.warmup}{' (dry run)' if a.dry_run else ''}: A={champ} B={cand} OUT={a.out}")
    if not a.dry_run:
        guard(a.foreign_wait_s)
    try:
        for w in range(a.warmup if not a.dry_run else 1):
            warm = run_leg(a, f"W{a.offset + w}", champ, env_a, suites, a.dry_run)
        if a.dry_run:
            want = sum(1 for s in suites if s != "long") * 2
            assert len(warm) >= want, f"incomplete metrics ({len(warm)}): {warm}"
            log("DRY_RUN_PASS " + json.dumps({"metrics": sorted(warm)}))
            return 0
        legs, done = {}, []
        for leg, arm in order:
            try:
                legs[leg] = run_leg(a, leg, champ if arm == "A" else cand, env_a if arm == "A" else env_b, suites, False)
            except ArmFailed as e:
                e.arm = arm
                raise
            new = pairs_of(order, legs)
            for p in new[len(done):]:
                print(pair_line(p["order"], p["champion"], p["candidate"]), flush=True)
            done = new
        summarize(a.out, legs, done)
        return 0
    except ArmFailed as e:
        arm = getattr(e, "arm", "A")
        log(f"LOOM_ARM_FAILED {'candidate' if arm == 'B' else 'champion'}: {e}")
        return 1 if arm == "B" else 2


if __name__ == "__main__":
    sys.exit(main())
