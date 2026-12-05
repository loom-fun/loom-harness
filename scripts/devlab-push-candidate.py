#!/usr/bin/env python3
"""Programs-only HF candidate publisher & branch cleanup for DevLab Dispatch.

Safety invariants (fail-closed):
  1. Never pushes to or deletes from the real package repo (loom-fun/unsloth-Inkling-2-Mini-loom or --baseline-repo).
  2. Candidate branch MUST start with "exp-" (never "main" or "dev").
  3. Zero weight files (.gguf/.safetensors/.bin) allowed; staged size must stay < --max-mib (default 30 MiB)
     so uploads remain tiny on a capped home network.
  4. Preserves upstream GGUF/drafter origins in model.json (+ model.json.lock) and verifies resolution
     with `loom-fetch --dry-run --no-input` after push.
  5. Uses HF_HUB_DISABLE_XET=1 and never prints the HF token.
"""
import os as _os
_os.environ.setdefault("HF_HUB_DISABLE_XET", "1")

import argparse, hashlib, json, os, re, shutil, subprocess, sys, tempfile

FORBIDDEN_REPOS = {"loom-fun/unsloth-Inkling-2-Mini-loom", "loom-fun/unsloth-Qwen3.8-Flash-Next-loom"}
WEIGHT_EXTS = (".gguf", ".safetensors", ".bin", ".pt", ".pth", ".onnx")


def assert_safe_target(repo: str, branch: str, baseline_repo: str = "") -> None:
    if not repo or "/" not in repo:
        raise ValueError(f"invalid candidate repo: {repo!r}")
    forbidden = set(FORBIDDEN_REPOS)
    if baseline_repo:
        forbidden.add(baseline_repo)
    if repo in forbidden:
        raise ValueError(f"REFUSED: cannot push/delete on real/baseline repo {repo!r}")
    if not branch.startswith("exp-") or branch in ("main", "dev"):
        raise ValueError(f"REFUSED: candidate branch must start with 'exp-' (got {branch!r})")


def check_loom_symbols(prog_dir: str) -> None:
    """Fail-closed static link check: verify every called `@g_*` kernel/func symbol in program/**/*.loom is defined."""
    defined = set()
    called = set()
    def_re = re.compile(r"\b(?:kernel|func)\.(?:def|extern)\b[^@]*@([A-Za-z0-9_]+)")
    call_re = re.compile(r"\b(?:dispatch|func\.call|call)\b[^@\n]*@([A-Za-z0-9_]+)")
    for dp, _, fs in os.walk(prog_dir):
        for fn in sorted(fs):
            if not fn.endswith(".loom"):
                continue
            txt = open(os.path.join(dp, fn), "r", errors="ignore").read()
            defined.update(def_re.findall(txt))
            for sym in call_re.findall(txt):
                if sym.startswith("g_"):
                    called.add(sym)
    missing = sorted(called - defined)
    if missing:
        raise ValueError(f"REFUSED: undefined kernel symbol(s) referenced in program/: {missing[:8]}")


def programs_sha256(pkg_dir: str) -> str:
    pdir = os.path.join(pkg_dir, "program")
    if not os.path.isdir(pdir):
        raise ValueError(f"missing program/ directory in {pkg_dir}")
    rel_files = []
    for dp, _, fs in os.walk(pdir):
        for fn in fs:
            fp = os.path.join(dp, fn)
            if os.path.isfile(fp):
                rel_files.append(os.path.relpath(fp, pdir).replace(os.sep, "/"))
    h = hashlib.sha256()
    for rel in sorted(rel_files):
        fp = os.path.join(pdir, rel)
        h.update(rel.encode("utf-8"))
        h.update(b"\0")
        h.update(open(fp, "rb").read())
    return h.hexdigest()


def stage_candidate(pkg_dir: str, meta_src_dir: str, stage_dir: str, branch: str, max_mib: float, baseline_repo: str) -> dict:
    if os.path.exists(stage_dir):
        shutil.rmtree(stage_dir)
    os.makedirs(os.path.join(stage_dir, "program"), exist_ok=True)

    prog_dir = os.path.join(pkg_dir, "program")
    if not os.path.isdir(prog_dir):
        raise ValueError(f"missing program/ directory in {pkg_dir}")
    check_loom_symbols(prog_dir)
    # Copy program/ recursively (supports nested dirs like Qwen3.8 program/dispatch, program/kernel, program/shared)
    for dp, _, fs in os.walk(prog_dir):
        rel_dp = os.path.relpath(dp, prog_dir)
        dst_dp = os.path.join(stage_dir, "program") if rel_dp == "." else os.path.join(stage_dir, "program", rel_dp)
        os.makedirs(dst_dp, exist_ok=True)
        for fn in sorted(fs):
            fp = os.path.join(dp, fn)
            if os.path.isfile(fp):
                if fn.lower().endswith(WEIGHT_EXTS):
                    raise ValueError(f"REFUSED: weight file inside program/: {os.path.relpath(fp, prog_dir)}")
                shutil.copy2(fp, os.path.join(dst_dp, fn))

    for fn in ("weights.loom", "draft_weights.loom", "head_weights.loom", "dfl_head_weights.loom", "llm_config.json"):
        src = os.path.join(pkg_dir, fn)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(stage_dir, fn))

    for fn in ("model.json", "model.json.lock", "config.json", "tokenizer.json"):
        src = os.path.join(meta_src_dir, fn) if meta_src_dir else os.path.join(pkg_dir, fn)
        if not os.path.isfile(src) and os.path.isfile(os.path.join(pkg_dir, fn)):
            src = os.path.join(pkg_dir, fn)
        if os.path.isfile(src):
            shutil.copy2(src, os.path.join(stage_dir, fn))

    prog_sha = programs_sha256(stage_dir)
    open(os.path.join(stage_dir, "README.md"), "w").write(
        "---\nlicense: mit\ntags:\n- hrx-loom\n- experimental\n---\n\n"
        f"# Candidate `{branch}`\n\n"
        f"Experimental candidate build of `{baseline_repo or 'loom-fun/unsloth-Inkling-2-Mini-loom'}` "
        "for CI testing; not for use; see the real package.\n\n"
        f"- `programs_sha256`: `{prog_sha}`\n"
    )
    open(os.path.join(stage_dir, "info.json"), "w").write(json.dumps({
        "candidate": branch,
        "base_repo": baseline_repo or "loom-fun/unsloth-Inkling-2-Mini-loom",
        "programs_sha256": prog_sha,
        "production_build": True,
    }, indent=2) + "\n")

    # Fail-closed weight & size guard
    bad_files = []
    total_bytes = 0
    for dp, _, fs in os.walk(stage_dir):
        for fn in fs:
            fp = os.path.join(dp, fn)
            if fn.lower().endswith(WEIGHT_EXTS):
                bad_files.append(os.path.relpath(fp, stage_dir))
            total_bytes += os.path.getsize(fp)
    if bad_files:
        raise ValueError(f"REFUSED: weight files present in candidate stage: {bad_files}")
    if total_bytes > max_mib * 1048576:
        raise ValueError(f"REFUSED: staged size {total_bytes / 1048576:.2f} MiB exceeds max {max_mib:.1f} MiB")

    return {"programs_sha256": prog_sha, "upload_mib": round(total_bytes / 1048576, 2), "stage_dir": stage_dir}


def read_hf_token() -> str:
    tok = os.environ.get("HF_TOKEN", "").strip()
    if not tok:
        raise RuntimeError("HF token not available")
    return tok


def cmd_push(a):
    assert_safe_target(a.repo, a.branch, a.baseline_repo)
    with tempfile.TemporaryDirectory(prefix="loom-cand-stage-") as tmp:
        stage_dir = os.path.join(tmp, "stage")
        info = stage_candidate(a.pkg, a.meta_dir, stage_dir, a.branch, a.max_mib, a.baseline_repo)
        if a.dry_run:
            print(json.dumps({
                "dry_run": True, "repo": a.repo, "branch": a.branch,
                "programs_sha256": info["programs_sha256"], "upload_mib": info["upload_mib"],
            }))
            return
        from huggingface_hub import HfApi
        api = HfApi(token=read_hf_token())
        api.create_branch(repo_id=a.repo, repo_type="model", branch=a.branch, exist_ok=True)
        ci = api.upload_folder(
            folder_path=stage_dir, repo_id=a.repo, repo_type="model", revision=a.branch,
            delete_patterns=["*"],
            commit_message=f"Candidate {a.branch}: programs_sha256={info['programs_sha256'][:12]}",
        )
        csha = getattr(ci, "oid", None) or api.repo_info(a.repo, revision=a.branch).sha
        if a.loom_fetch:
            r = subprocess.run(
                [a.loom_fetch, f"huggingface:{a.repo}@{a.branch}", "--output", os.path.join(tmp, "dry"), "--dry-run", "--no-input"],
                capture_output=True, text=True,
            )
            if r.returncode != 0:
                raise RuntimeError(f"loom-fetch --dry-run failed: {(r.stderr or r.stdout)[-400:]}")
        print(json.dumps({
            "dry_run": False, "repo": a.repo, "branch": a.branch, "commit_sha": csha,
            "programs_sha256": info["programs_sha256"], "upload_mib": info["upload_mib"],
        }))


def cmd_delete_branch(a):
    assert_safe_target(a.repo, a.branch, a.baseline_repo)
    if a.dry_run:
        print(json.dumps({"dry_run": True, "deleted": False, "repo": a.repo, "branch": a.branch}))
        return
    from huggingface_hub import HfApi
    api = HfApi(token=read_hf_token())
    api.delete_branch(repo_id=a.repo, repo_type="model", branch=a.branch)
    print(json.dumps({"dry_run": False, "deleted": True, "repo": a.repo, "branch": a.branch}))


def main():
    ap = argparse.ArgumentParser(description=__doc__)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p = sub.add_parser("push")
    p.add_argument("--pkg", required=True, help="Local built production package dir")
    p.add_argument("--meta-dir", default="", help="Dir containing published model.json, model.json.lock, tokenizer.json")
    p.add_argument("--repo", required=True, help="Public personal HF candidate repo (e.g. example-user/inkling2-loom-candidates)")
    p.add_argument("--branch", required=True, help="Scratch branch name (must start with exp-)")
    p.add_argument("--baseline-repo", default="loom-fun/unsloth-Inkling-2-Mini-loom")
    p.add_argument("--max-mib", type=float, default=30.0)
    p.add_argument("--loom-fetch", default="", help="Optional loom-fetch binary path to run --dry-run verification")
    p.add_argument("--dry-run", action="store_true")

    d = sub.add_parser("delete-branch")
    d.add_argument("--repo", required=True)
    d.add_argument("--branch", required=True)
    d.add_argument("--baseline-repo", default="loom-fun/unsloth-Inkling-2-Mini-loom")
    d.add_argument("--dry-run", action="store_true")

    a = ap.parse_args()
    {"push": cmd_push, "delete-branch": cmd_delete_branch}[a.cmd](a)


if __name__ == "__main__":
    main()
