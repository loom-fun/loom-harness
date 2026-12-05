#!/usr/bin/env python3
"""Unified declarative DEV_CHECKS & main-release sweep runner (NO per-candidate shell scripts!).

Modes:
  1. Legacy main-sweep preflight (--prod-pkg + --hooks-twin-pkg --dry-run)
  2. Declarative dev-min mode (--mode dev-min --manifest <json> [--preflight | --execute]):
       - Builds a declarative plan (check name -> script path + args) from the candidate manifest
       - Preflights EVERY planned command: verifies every script path exists AND runs `<py> <script> --help`
         checking EVERY `--flag` in args appears in `--help` BEFORE touching any GPU lock
       - Automatically builds the P01+P11 logits twin from WORKSPACE/cfg.json + WORKSPACE/tok/tokenizer_pkg.json + env_diff
       - Executes sequentially under ONE local GPU lock, enforcing ZERO-CHECK / 0s RUNTIME = HARD FAIL on every step!
"""
import argparse, glob, json, os, re, shutil, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
HARNESS_ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
sys.path.insert(0, HERE)
import numeric_gate as ng


def resolve_workspace_venv(workspace_dir=None, explicit_venv=None):
    if explicit_venv:
        return os.path.expanduser(explicit_venv)
    if os.environ.get("LOOM_VENV"):
        return os.path.expanduser(os.environ["LOOM_VENV"])
    if workspace_dir:
        cfg_path = os.path.join(workspace_dir, "loom-distro.json")
        if os.path.isfile(cfg_path):
            v = json.load(open(cfg_path)).get("venv")
            if v:
                return os.path.expanduser(v)
    return None


def detect_pkg_sdk_pin(pkg):
    """Return package SDK pin (e.g. '0.3.0') from llm_config.json, model.json, or service.loom ABI."""
    svc = os.path.join(pkg, "program", "service.loom")
    if os.path.isfile(svc):
        txt = open(svc, "r", errors="ignore").read()
        m = re.search(r"func\.def\s+public\s+@text_publish_epoch_v1\(([^)]*)\)", txt)
        if m:
            argc = len([a for a in m.group(1).split(",") if a.strip()])
            if argc >= 14:
                return "0.3.0"
    for fn in ("llm_config.json", "model.json"):
        p = os.path.join(pkg, fn)
        if os.path.isfile(p):
            try:
                sdk = json.load(open(p)).get("sdk")
                if isinstance(sdk, dict):
                    sdk = sdk.get("hrx_loom")
                if sdk:
                    return str(sdk).strip()
            except Exception:
                pass
    return None


def detect_venv_sdk_version(venv_dir):
    if not venv_dir:
        return None
    for pat in (
        os.path.join(venv_dir, "lib", "python*", "site-packages", "hrx_loom-*.dist-info", "METADATA"),
        os.path.join(venv_dir, "Lib", "site-packages", "hrx_loom-*.dist-info", "METADATA"),
    ):
        for meta in glob.glob(pat):
            for line in open(meta, "r", errors="ignore"):
                if line.startswith("Version:"):
                    return line.split(":", 1)[1].strip()
    py = os.path.join(venv_dir, "bin", "python")
    if os.path.isfile(py):
        r = subprocess.run(
            [py, "-c", "import importlib.metadata; print(importlib.metadata.version('hrx-loom'))"],
            capture_output=True, text=True, timeout=10,
        )
        if r.returncode == 0 and r.stdout.strip():
            return r.stdout.strip()
    return None


def assert_sdk_matches(pkg, venv_dir, step_label="sweep"):
    pkg_sdk = detect_pkg_sdk_pin(pkg)
    if not venv_dir or not pkg_sdk:
        return {"pkg_sdk": pkg_sdk, "venv_sdk": detect_venv_sdk_version(venv_dir) if venv_dir else None}
    venv_sdk = detect_venv_sdk_version(venv_dir)
    if not venv_sdk:
        raise RuntimeError(f"{step_label}: cannot determine hrx-loom version in venv {venv_dir} (package requires sdk={pkg_sdk})")
    if venv_sdk != pkg_sdk:
        raise RuntimeError(
            f"{step_label}: SDK version mismatch — venv {venv_dir} has hrx-loom=={venv_sdk}, "
            f"but package {pkg} requires sdk=={pkg_sdk} (set LOOM_VENV or --venv to matching SDK)"
        )
    return {"pkg_sdk": pkg_sdk, "venv_sdk": venv_sdk}


def check_prod_clean(pkg):
    mp = os.path.join(pkg, "model.json")
    if not os.path.isfile(mp):
        raise RuntimeError(f"prod package missing model.json: {mp}")
    m = json.load(open(mp))
    for v in (m.get("variants") or {}).values():
        for s in (v.get("services") or {}).values():
            if (s.get("config") or {}).get("llm.logits"):
                raise RuntimeError(f"prod package {mp} has llm.logits=true (expected false on production build)")
    llm = os.path.join(pkg, "program", "llm.loom")
    if os.path.isfile(llm) and "g_p11d_plan" in open(llm, "r", errors="ignore").read():
        raise RuntimeError(f"prod package {llm} contains g_p11d_plan hooks (expected production build)")


def build_plan(prod_pkg, hooks_twin_pkg, venv_dir=None, workspace_dir=None):
    check_prod_clean(prod_pkg)
    ng.assert_hooks_present(hooks_twin_pkg, require_p11d=True)
    resolved_venv = resolve_workspace_venv(workspace_dir=workspace_dir, explicit_venv=venv_dir)
    steps = [
        {"step": "scenarios",               "pkg": prod_pkg,       "kind": "production"},
        {"step": "gate_multisession",       "pkg": prod_pkg,       "kind": "production"},
        {"step": "prefix_reuse",            "pkg": prod_pkg,       "kind": "production"},
        {"step": "self_consistency_t1",     "pkg": prod_pkg,       "kind": "production"},
        {"step": "self_consistency_logits", "pkg": hooks_twin_pkg, "kind": "hooks_twin"},
        {"step": "tool_fixtures",           "pkg": prod_pkg,       "kind": "production"},
        {"step": "strict_numeric_greedy",   "pkg": prod_pkg,       "kind": "production"},
        {"step": "strict_numeric_digest",   "pkg": hooks_twin_pkg, "kind": "hooks_twin"},
        {"step": "chunking",                "pkg": prod_pkg,       "kind": "production"},
        {"step": "gates_full",              "pkg": prod_pkg,       "kind": "production"},
    ]
    for st in steps:
        sdk_info = assert_sdk_matches(st["pkg"], resolved_venv, step_label=st["step"])
        if resolved_venv:
            st["venv"] = resolved_venv
        if sdk_info["pkg_sdk"]:
            st["pkg_sdk"] = sdk_info["pkg_sdk"]
        if sdk_info["venv_sdk"]:
            st["venv_sdk"] = sdk_info["venv_sdk"]
    return steps


def validate_step_result(name, rc, elapsed_s, json_obj=None):
    """HARD RULE: zero executed checks or <=0s runtime is ALWAYS FAIL, even if verdict=='PASS'."""
    if rc != 0:
        return False, f"{name}: non-zero rc={rc}"
    if elapsed_s <= 0.0:
        return False, f"{name}: non-positive runtime ({elapsed_s}s)"
    if isinstance(json_obj, dict):
        if "verdict" in json_obj and str(json_obj["verdict"]).upper() != "PASS":
            return False, f"{name}: verdict={json_obj['verdict']}"
        if "total_seconds" in json_obj and float(json_obj["total_seconds"] or 0.0) <= 0.0:
            return False, f"{name}: reported total_seconds={json_obj['total_seconds']} <= 0"
        if "checks" in json_obj:
            ch = json_obj["checks"]
            n_ch = len(ch) if isinstance(ch, (dict, list)) else 0
            if n_ch == 0:
                return False, f"{name}: zero executed checks (checks={ch})"
    return True, "ok"


def resolve_loom_skills_env(workspace_dir=None, manifest=None):
    """Resolve LOOM_SKILLS and LOOM_BENCH_SCRIPTS from manifest, workspace loom-distro.json, or repo .agents/skills."""
    m = manifest or {}
    if m.get("loom_skills"):
        skills_dir = os.path.expanduser(str(m["loom_skills"]))
    else:
        candidates = []
        if os.environ.get("LOOM_SKILLS"):
            candidates.append(os.path.expanduser(os.environ["LOOM_SKILLS"]))
        if workspace_dir:
            cfg_p = os.path.join(os.path.expanduser(workspace_dir), "loom-distro.json")
            if os.path.isfile(cfg_p):
                try:
                    cfg = json.load(open(cfg_p))
                    for k in ("skills", "loomSkills", "loom_skills"):
                        if isinstance(cfg.get(k), str) and cfg[k].strip():
                            candidates.append(os.path.expanduser(cfg[k].strip()))
                except Exception:
                    pass
            candidates.append(os.path.abspath(os.path.join(os.path.expanduser(workspace_dir), "..", "..", ".agents", "skills")))
        skills_dir = next((c for c in candidates if os.path.isdir(os.path.join(c, "loom-benchmark", "scripts"))), candidates[0])
    bench_scripts = (
        os.path.expanduser(str(m["loom_bench_scripts"]))
        if m.get("loom_bench_scripts")
        else os.path.join(skills_dir, "loom-benchmark", "scripts")
    )
    return {"LOOM_SKILLS": skills_dir, "LOOM_BENCH_SCRIPTS": bench_scripts}


def build_dev_min_plan(manifest):
    """Declarative DEV_CHECKS plan generated purely from candidate manifest (no per-candidate scripts!)."""
    ws = os.path.expanduser(manifest.get("workspace") or os.getcwd())
    prod_pkg = os.path.expanduser(manifest["prod_pkg"])
    out_dir = os.path.expanduser(manifest["out_dir"])
    venv = resolve_workspace_venv(workspace_dir=ws, explicit_venv=manifest.get("venv")) or os.path.expanduser("~/loom/.venv03")
    py_bin = os.path.expanduser(manifest.get("python") or "~/loom/.tools/bin/python")
    seeds = int(manifest.get("seeds") or 4)
    kit_dir = os.path.expanduser(manifest.get("kit_dir") or os.path.join(out_dir, "kit_extracted", "kit"))
    twin_pkg = os.path.expanduser(manifest.get("hooks_twin_pkg") or os.path.join(out_dir, "pkg_p01p11_twin"))
    include_chunking = bool(manifest.get("include_chunking", True))
    include_prefix = bool(manifest.get("include_prefix_reuse", True))
    include_self_consistency = bool(manifest.get("include_self_consistency", True))
    include_card_smoke = bool(manifest.get("include_card_smoke", True))
    include_gates_full = bool(manifest.get("include_gates_full", False))
    exactness = str(manifest.get("exactness") or "exact")
    include_cpu_ref = (exactness == "non-exact") or bool(manifest.get("include_cpu_ref_quality", False))
    cpu_ref_cand = manifest.get("cpu_ref_cand_metrics")
    cpu_ref_champ = manifest.get("cpu_ref_champ_metrics")
    card_scripts_dir = os.path.expanduser(manifest.get("card_scripts_dir") or "~/.cache/loom-scratch/s10-dev-release/loom_skills_local/skills/loom-benchmark/scripts")

    plan = []
    if include_chunking:
        plan.append({
            "name": "chunking",
            "script": os.path.join(HERE, "numeric_gate.py"),
            "subcmd": "chunking",
            "args": ["chunking", "--pkg", prod_pkg, "--out", os.path.join(out_dir, "chunking"), "--venv", venv],
        })
    if include_prefix:
        plan.append({
            "name": "prefix_reuse_endpoint",
            "script": os.path.join(ws, "scripts", "gate_prefix_reuse.py"),
            "args": [prod_pkg, "--p01-pkg", twin_pkg, "--checks", "logits", "--p-list", "6144", "--s-list", "16,128", "--out-json", os.path.join(out_dir, "prefix_endpoint.json")],
            "out_json": os.path.join(out_dir, "prefix_endpoint.json"),
        })
    if include_self_consistency:
        plan.append({
            "name": "self_consistency",
            "script": os.path.join(ws, "scripts", "gate_self_consistency.py"),
            "args": [prod_pkg, "--kit", kit_dir, "--seeds", str(seeds), "--no-dirty"],
        })
    if include_card_smoke:
        plan.append({
            "name": "card_local_smoke",
            "script": os.path.join(HERE, "run_card_session.py"),
            "args": [
                "--session", "1", "--smoke",
                "--py", py_bin,
                "--serve", os.path.join(venv, "bin", "loom-serve"),
                "--scripts", card_scripts_dir,
                "--pkg", prod_pkg,
                "--out", os.path.join(out_dir, "card_smoke_tmp"),
                "--smoke-receipt", os.path.join(out_dir, "local_smoke_receipt.json"),
            ],
            "out_json": os.path.join(out_dir, "local_smoke_receipt.json"),
        })
    if include_cpu_ref and cpu_ref_cand and cpu_ref_champ:
        plan.append({
            "name": "cpu_ref_quality",
            "script": os.path.join(HERE, "cpu_ref_gate.py"),
            "subcmd": "compare",
            "args": [
                "compare",
                "--cand-metrics", os.path.expanduser(str(cpu_ref_cand)),
                "--champ-metrics", os.path.expanduser(str(cpu_ref_champ)),
                "--exactness", exactness,
                "--out", os.path.join(out_dir, "cpu_ref_quality.json"),
            ],
            "out_json": os.path.join(out_dir, "cpu_ref_quality.json"),
        })
    if include_gates_full:
        if not manifest.get("gguf") or not manifest.get("llamacpp_dir"):
            raise SystemExit("full_sweep: gates_full needs gguf and llamacpp_dir in the manifest")
        gguf = os.path.expanduser(manifest["gguf"])
        llamacpp_dir = os.path.expanduser(manifest["llamacpp_dir"])
        llama_cache = os.path.expanduser(manifest.get("llama_cache") or os.path.join(ws, "bench", "llama_cache"))
        gates_sh = os.path.expanduser(manifest.get("gates_sh") or os.path.join(card_scripts_dir, "gates.sh"))
        plan.append({
            "name": "gates_full",
            "script": os.path.join(HERE, "run_gates_full.py"),
            "args": [
                "--pkg", prod_pkg, "--gguf", gguf,
                "--bench-dir", os.path.join(out_dir, "gates_full"),
                "--llamacpp-dir", llamacpp_dir,
                "--llama-cache", llama_cache,
                "--gates-sh", gates_sh,
                "--venv", venv, "--level", "full",
            ],
        })
    skills_env = resolve_loom_skills_env(ws, manifest)
    return {
        "name": manifest["name"],
        "workspace": ws,
        "prod_pkg": prod_pkg,
        "hooks_twin_pkg": twin_pkg,
        "kit_dir": kit_dir,
        "kit_commit": manifest.get("kit_commit"),
        "env_diff": manifest.get("env_diff") or {},
        "required_env": {**skills_env, "LOOM_VENV": venv},
        "out_dir": out_dir,
        "venv": venv,
        "python": py_bin,
        "is_control": bool(manifest.get("is_control", False)),
        "exactness": exactness,
        "require_p11d_twin": bool(manifest.get("require_p11d_twin", False)),
        "continue_on_error": False,
        "steps": plan,
    }


def build_main_plan(manifest):
    """Full MAIN-promotion declarative sweep plan (--mode main; strictly --dry-run evidence prep, NEVER pushes main!)."""
    ws = os.path.expanduser(manifest.get("workspace") or os.getcwd())
    prod_pkg = os.path.expanduser(manifest["prod_pkg"])
    out_dir = os.path.expanduser(manifest["out_dir"])
    venv = resolve_workspace_venv(workspace_dir=ws, explicit_venv=manifest.get("venv")) or os.path.expanduser("~/loom/.venv03")
    py_bin = os.path.expanduser(manifest.get("python") or "~/loom/.tools/bin/python")
    kit_dir = os.path.expanduser(manifest.get("kit_dir") or os.path.join(out_dir, "kit_extracted", "kit"))
    twin_pkg = os.path.expanduser(manifest.get("hooks_twin_pkg") or os.path.join(out_dir, "pkg_p01p11_twin"))
    num_dir = os.path.join(ws, "bench", "numeric")
    seeds = int(manifest.get("seeds") or 50)
    plan = [
        {
            "name": "scenarios",
            "script": os.path.join(HERE, "scenarios.py"),
            "args": [prod_pkg, "--log", os.path.join(out_dir, "scenarios.log")],
        },
        {
            "name": "gate_multisession",
            "script": os.path.join(HERE, "gate_multisession.py"),
            "args": ["--pkg", prod_pkg, "--serve", os.path.join(venv, "bin", "loom-serve"), "--out", os.path.join(out_dir, "multisession.json")],
            "out_json": os.path.join(out_dir, "multisession.json"),
        },
        {
            "name": "prefix_reuse_full",
            "script": os.path.join(ws, "scripts", "gate_prefix_reuse.py"),
            "args": [prod_pkg, "--p01-pkg", twin_pkg, "--checks", "logits,t1,dspark", "--p-list", "27,1024,4096,6144", "--s-list", "16,128", "--out-json", os.path.join(out_dir, "prefix_reuse_full.json")],
            "out_json": os.path.join(out_dir, "prefix_reuse_full.json"),
        },
        {
            "name": "self_consistency_full",
            "script": os.path.join(ws, "scripts", "gate_self_consistency.py"),
            "args": [prod_pkg, "--kit", kit_dir, "--seeds", str(seeds)],
        },
        {
            "name": "chunking",
            "script": os.path.join(HERE, "numeric_gate.py"),
            "subcmd": "chunking",
            "args": ["chunking", "--pkg", prod_pkg, "--out", os.path.join(out_dir, "chunking"), "--venv", venv],
        },
        {
            "name": "tool_fixtures",
            "script": os.path.join(HERE, "numeric_gate.py"),
            "subcmd": "fixtures",
            "args": ["fixtures", "--pkg", prod_pkg, "--out", os.path.join(out_dir, "tool_fixtures"), "--set", os.path.join(num_dir, "tool_fixtures.json"), "--venv", venv],
        },
        {
            "name": "strict_numeric_greedy",
            "script": os.path.join(HERE, "numeric_gate.py"),
            "subcmd": "greedy",
            "args": ["greedy", "--pkg", prod_pkg, "--out", os.path.join(out_dir, "greedy50"), "--set", os.path.join(num_dir, "greedy.json"), "--venv", venv],
        },
        {
            "name": "strict_numeric_digest",
            "script": os.path.join(HERE, "numeric_gate.py"),
            "subcmd": "digest",
            "args": ["digest", "--pkg", twin_pkg, "--out", os.path.join(out_dir, "corpus_digest"), "--set", os.path.join(num_dir, "corpus.json"), "--kit", kit_dir, "--venv", venv],
        },
    ]
    skills_env = resolve_loom_skills_env(ws, manifest)
    return {
        "name": manifest["name"],
        "workspace": ws,
        "prod_pkg": prod_pkg,
        "hooks_twin_pkg": twin_pkg,
        "kit_dir": kit_dir,
        "kit_commit": manifest.get("kit_commit"),
        "env_diff": manifest.get("env_diff") or {},
        "required_env": {**skills_env, "LOOM_VENV": venv},
        "out_dir": out_dir,
        "venv": venv,
        "python": py_bin,
        "is_control": False,
        "require_p11d_twin": True,
        "continue_on_error": True,
        "steps": plan,
    }


def preflight_dev_min_plan(spec):
    """Verify EVERY planned script exists, ALL required env vars resolve to real paths, AND `--help` matches EVERY `--flag`."""
    errors = []
    py_bin = spec["python"]
    if not os.path.isfile(py_bin):
        errors.append(f"python binary missing: {py_bin}")

    # Verify required env vars (LOOM_SKILLS, LOOM_BENCH_SCRIPTS, bench_common.py, LOOM_VENV, loom-serve)
    req_env = spec.get("required_env") or {}
    for k, v in req_env.items():
        if not v or not os.path.exists(v):
            errors.append(f"required env {k} does not resolve to an existing path: {v}")
    bs = req_env.get("LOOM_BENCH_SCRIPTS")
    if bs and not os.path.isfile(os.path.join(bs, "bench_common.py")):
        errors.append(f"LOOM_BENCH_SCRIPTS missing bench_common.py: {bs}")
    if req_env.get("LOOM_VENV") and not os.path.isfile(os.path.join(req_env["LOOM_VENV"], "bin", "loom-serve")):
        errors.append(f"LOOM_VENV missing bin/loom-serve: {req_env['LOOM_VENV']}")

    try:
        check_prod_clean(spec["prod_pkg"])
        assert_sdk_matches(spec["prod_pkg"], spec["venv"], step_label="dev-min-preflight")
    except Exception as e:
        errors.append(str(e))

    pf_env = dict(os.environ)
    for k, v in req_env.items():
        pf_env[str(k)] = str(v)

    for st in spec["steps"]:
        sc = st["script"]
        if not os.path.isfile(sc):
            errors.append(f"{st['name']}: script path does not exist: {sc}")
            continue
        help_cmd = [py_bin, sc, st["subcmd"], "--help"] if st.get("subcmd") else [py_bin, sc, "--help"]
        r = subprocess.run(help_cmd, env=pf_env, capture_output=True, text=True, timeout=20)
        txt = (r.stdout or "") + "\n" + (r.stderr or "")
        if r.returncode != 0:
            errors.append(f"{st['name']}: --help failed rc={r.returncode}: {txt.strip()[-200:]}")
            continue
        for i, tok in enumerate(st["args"]):
            if tok.startswith("--") and tok not in txt:
                errors.append(f"{st['name']}: flag {tok} not in `{os.path.basename(sc)} --help`")
            if tok == "--set" and i + 1 < len(st["args"]) and not os.path.isfile(st["args"][i + 1]):
                errors.append(f"{st['name']}: --set path missing: {st['args'][i + 1]}")
    return {"ok": len(errors) == 0, "errors": errors, "steps_checked": len(spec["steps"]), "required_env": req_env}


def ensure_kit_and_p01_twin(spec):
    """Extract kit_commit (if specified) and auto-build P01+P11 logits twin using WORKSPACE/cfg.json (same as gate_self_consistency.py)."""
    ws = spec["workspace"]
    kit_dir = spec["kit_dir"]
    needs_kit = any(st["name"] in ("self_consistency", "self_consistency_full", "prefix_reuse_endpoint", "prefix_reuse_full", "strict_numeric_digest") for st in spec["steps"])
    if not needs_kit:
        return
    if spec.get("kit_commit") and not os.path.isfile(os.path.join(kit_dir, "build.py")):
        extract_root = os.path.dirname(kit_dir)
        os.makedirs(extract_root, exist_ok=True)
        p1 = subprocess.run(["git", "-C", ws, "archive", spec["kit_commit"], "kit"], capture_output=True, check=True)
        subprocess.run(["tar", "-x", "-C", extract_root], input=p1.stdout, check=True)
    if not os.path.isfile(os.path.join(kit_dir, "build.py")):
        raise RuntimeError(f"kit build.py missing at {kit_dir}")

    twin_pkg = spec["hooks_twin_pkg"]
    needs_twin = any(st["name"] in ("prefix_reuse_endpoint", "prefix_reuse_full", "strict_numeric_digest") for st in spec["steps"])
    need_p11 = bool(spec.get("require_p11d_twin")) or any(st["name"] == "strict_numeric_digest" for st in spec["steps"])
    if not needs_twin:
        return
    if os.path.isfile(os.path.join(twin_pkg, "model.json")):
        mj = open(os.path.join(twin_pkg, "model.json")).read()
        llm_txt = open(os.path.join(twin_pkg, "program", "llm.loom"), errors="ignore").read() if os.path.isfile(os.path.join(twin_pkg, "program", "llm.loom")) else ""
        if '"llm.logits": true' in mj and (not need_p11 or "g_p11d_plan" in llm_txt):
            return
    if os.path.exists(twin_pkg):
        shutil.rmtree(twin_pkg)
    cfg = os.path.join(ws, "cfg.json")
    tok = os.path.join(ws, "tok", "tokenizer_pkg.json")
    cands = sorted(glob.glob(os.path.join(spec["prod_pkg"], "parameter", "dspark*.gguf")))
    drafter = os.path.realpath(cands[0]) if cands else os.path.realpath(os.path.join(ws, "..", "..", "models", "Inkling-2-Mini-GGUF-new", "dspark-Inkling-2-Mini-Q8_0.gguf"))
    env = dict(os.environ)
    for k, v in (spec.get("env_diff") or {}).items():
        env[str(k)] = str(v)
    env["P01_HOOKS"] = "1"
    if need_p11:
        env["P11_DIGEST"] = "1"
        env["INK_P11_DIGEST"] = "1"
    env["LOOM_VENV"] = spec["venv"]
    heavy_sem = os.path.join(HARNESS_ROOT, "scripts", "heavy-sem.sh")
    cmd = ([heavy_sem] if os.path.isfile(heavy_sem) else []) + [
        spec["python"], os.path.join(kit_dir, "build.py"),
        cfg, twin_pkg,
        "--tokenizer", tok,
        "--context", "262144", "--prefill", "4096",
        "--drafter", drafter, "--draft", "dflash", "--draft-depth", "3",
    ]
    r = subprocess.run(cmd, env=env, capture_output=True, text=True, timeout=360)
    if r.returncode != 0:
        raise RuntimeError(f"P01 twin build failed rc={r.returncode}:\n{r.stderr[-800:]}\n{r.stdout[-500:]}")
    mjp = os.path.join(twin_pkg, "model.json")
    raw_mj = open(mjp, "r", encoding="utf-8").read()
    updated_mj = raw_mj.replace('"llm.logits": false', '"llm.logits": true')
    if not updated_mj.strip().startswith("{") or '"llm.logits": true' not in updated_mj:
        raise RuntimeError(f"invalid twin model.json after logits enable: {mjp} (len={len(updated_mj)})")
    json.loads(updated_mj)
    with open(mjp, "w", encoding="utf-8") as mf:
        mf.write(updated_mj)


def execute_dev_min_plan(spec):
    """Run declarative DEV_CHECKS plan end-to-end with strict zero-check/0s guard on every step."""
    os.makedirs(spec["out_dir"], exist_ok=True)
    pf = preflight_dev_min_plan(spec)
    if not pf["ok"]:
        raise RuntimeError("PREFLIGHT_FAIL: " + "; ".join(pf["errors"]))

    ensure_kit_and_p01_twin(spec)

    env = dict(os.environ)
    for k, v in (spec.get("required_env") or {}).items():
        env[str(k)] = str(v)
    for k, v in (spec.get("env_diff") or {}).items():
        env[str(k)] = str(v)
    env["LOOM_VENV"] = spec["venv"]

    continue_on_error = bool(spec.get("continue_on_error", False))
    t_all = time.time()
    results = []
    failed_steps = []
    all_ok = True
    for st in spec["steps"]:
        cmd = [spec["python"], st["script"]] + st["args"]
        print(f"=== [full_sweep] START {st['name']} ===", flush=True)
        t0 = time.time()
        r = subprocess.run(cmd, env=env, capture_output=True, text=True)
        dt = round(time.time() - t0, 2)
        log_path = os.path.join(spec["out_dir"], f"{st['name']}.log")
        open(log_path, "w").write((r.stdout or "") + "\n--- STDERR ---\n" + (r.stderr or ""))

        parsed_json = None
        if st.get("out_json") and os.path.isfile(st["out_json"]):
            try:
                parsed_json = json.load(open(st["out_json"]))
            except Exception:
                pass
        if parsed_json is None:
            for ln in reversed((r.stdout or "").splitlines()):
                if ln.strip().startswith("{") and ln.strip().endswith("}"):
                    try:
                        parsed_json = json.loads(ln.strip())
                        break
                    except Exception:
                        pass

        # Special validation for card_local_smoke receipt
        if st["name"] == "card_local_smoke" and isinstance(parsed_json, dict):
            if parsed_json.get("verdict") == "LOCAL_CARD_SMOKE_PASS" and parsed_json.get("numbers_discarded") is True:
                parsed_json = {"verdict": "PASS", "total_seconds": dt, "checks": {k: True for k in (parsed_json.get("steps_passed") or [])}}

        ok, why = validate_step_result(st["name"], r.returncode, dt, parsed_json)
        results.append({
            "name": st["name"], "ok": ok, "rc": r.returncode, "seconds": dt,
            "reason": why, "log": log_path,
        })
        print(f"=== [full_sweep] {'PASS' if ok else 'FAIL'} {st['name']} ({dt}s): {why} ===", flush=True)
        if not ok:
            all_ok = False
            failed_steps.append(f"{st['name']} ({why})")
            if not continue_on_error:
                break

    total_s = round(time.time() - t_all, 1)
    executed = sum(1 for x in results if x["ok"])
    if executed == 0 or total_s <= 0.0:
        all_ok = False
    summary = {
        "name": spec["name"],
        "is_control": spec["is_control"],
        "verdict": "PASS" if all_ok else "FAIL",
        "executed_checks": executed,
        "planned_checks": len(spec["steps"]),
        "total_seconds": total_s,
        "continue_on_error": continue_on_error,
        "failed_steps": failed_steps,
        "steps": results,
    }
    sum_path = os.path.join(spec["out_dir"], "dev_checks_summary.json")
    open(sum_path, "w").write(json.dumps(summary, indent=2) + "\n")
    open(os.path.join(spec["out_dir"], "result.json"), "w").write(json.dumps(summary, indent=2) + "\n")
    print(json.dumps(summary, indent=2), flush=True)
    if not all_ok:
        raise SystemExit(f"FULL_SWEEP_FAIL: {len(failed_steps)} step(s) failed: {', '.join(failed_steps)}")
    return summary


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--mode", choices=["main-sweep", "dev-min", "main"], default="main-sweep")
    ap.add_argument("--manifest", default=None, help="JSON candidate manifest for --mode dev-min or --mode main")
    ap.add_argument("--preflight", action="store_true", help="preflight script paths + --help flags only (no GPU!)")
    ap.add_argument("--execute", action="store_true", help="execute declarative plan sequentially")
    ap.add_argument("--prod-pkg", default=None)
    ap.add_argument("--hooks-twin-pkg", default=None)
    ap.add_argument("--venv", default=None)
    ap.add_argument("--workspace", default=None)
    ap.add_argument("--dry-run", action="store_true")
    a = ap.parse_args()

    if a.mode in ("dev-min", "main"):
        if not a.manifest or not os.path.isfile(a.manifest):
            raise SystemExit(f"--mode {a.mode} requires existing --manifest JSON")
        manifest = json.load(open(a.manifest))
        spec = build_main_plan(manifest) if a.mode == "main" else build_dev_min_plan(manifest)
        if a.preflight or a.dry_run or not a.execute:
            pf = preflight_dev_min_plan(spec)
            print(json.dumps({"preflight": "PASS" if pf["ok"] else "FAIL", "mode": a.mode, "plan": spec, "errors": pf["errors"]}, indent=2))
            sys.exit(0 if pf["ok"] else 1)
        execute_dev_min_plan(spec)
        return

    if not a.prod_pkg or not a.hooks_twin_pkg:
        raise SystemExit("--mode main-sweep requires --prod-pkg and --hooks-twin-pkg")
    plan = build_plan(
        os.path.abspath(a.prod_pkg),
        os.path.abspath(a.hooks_twin_pkg),
        venv_dir=a.venv,
        workspace_dir=os.path.abspath(a.workspace) if a.workspace else None,
    )
    print(json.dumps({"preflight": "PASS", "dry_run": a.dry_run, "steps": plan}, indent=2))


if __name__ == "__main__":
    main()
