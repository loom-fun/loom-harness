"""A shadow of a package whose parameter files point into the Hugging Face cache, for publish_package.py prepare.

    hf_shadow.py PKG OUT [--hub ~/.cache/huggingface/hub]

publish_package.py takes a parameter file's origin from its link chain, which must reach a snapshots/<rev>/<file> entry
of the Hugging Face cache. A package built from a model directory whose files are hard links to the cache's blobs
(models/Inkling-2-Mini-GGUF-new: same inodes as snapshot 8078d149) holds the same bytes but no such chain, so prepare
refuses it ("not a file of the Hugging Face cache"). OUT mirrors PKG: every file a link to the original, except that a
parameter file is linked to the snapshot entry whose file is the same inode (the same bytes, by construction). PKG is
not changed. A parameter file with no such snapshot entry is an error (nothing is guessed).

    --pin-lock LOCK   a parameter file downloaded outside the cache (no snapshot entry) is pinned by the previous release's
                      model.json.lock instead: the lock entry with its file name must have its size and sha256, and the file
                      gets a snapshot entry named by that origin's repository and revision in OUT.hub/ (not the real cache).
                      OUT.origins gets the --origin=NAME=DIR flags loom-fetch needs to resolve such files offline.
                      A parameter file the previous release did not have (qwen36: the published 3.6 main had no
                      projector and no drafter) is pinned by the SOURCE.txt next to its real file (REPO@REVISION,
                      written when it was downloaded), checked against Hugging Face's size and LFS sha256 of
                      REPO@REVISION/FILE; its origin is the previous lock's origin of that repository (the same revision),
                      else named as publish_package prepare names it (drafter for a draft/drafter parameter, else the
                      parameter's name). Without SOURCE.txt, or on any mismatch, it is an error as before.
    --keep-presets M  presets the previous published model.json M has and PKG's lacks (a hand-added hardware preset) are
                      kept: OUT/model.json becomes a file with them added; PKG's own presets win.
    --skip-gate-files the gates' files in PKG (spec_check.py's model_target.json and model_depth{D}.json, model_d{D}.json)
                      are left out of OUT, so publish_package prepare does not ship them: they are gate artifacts with no
                      origins and no hand-added presets (qwen35 dev carried stale ones, 2026-11-26).
"""
import re
import argparse
import hashlib
import json
import os
import shutil
import sys


def snapshot_entries(hub):
    """{(device, inode): snapshot entry path} of every file in the cache's snapshots."""
    out = {}
    for repo in sorted(os.listdir(hub)) if os.path.isdir(hub) else []:
        snaps = os.path.join(hub, repo, "snapshots")
        if not repo.startswith("models--") or not os.path.isdir(snaps):
            continue
        for rev in sorted(os.listdir(snaps)):
            for root, _, files in os.walk(os.path.join(snaps, rev)):
                for f in files:
                    p = os.path.join(root, f)
                    try:
                        st = os.stat(p)
                    except OSError:
                        continue
                    out.setdefault((st.st_dev, st.st_ino), p)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("pkg")
    ap.add_argument("out")
    ap.add_argument("--hub", default=os.path.expanduser("~/.cache/huggingface/hub"))
    ap.add_argument("--pin-lock")
    ap.add_argument("--keep-presets")
    ap.add_argument("--skip-gate-files", action="store_true")
    a = ap.parse_args()
    pkg, out = os.path.abspath(a.pkg), os.path.abspath(a.out)
    shutil.rmtree(out, ignore_errors=True)
    shutil.rmtree(out + ".hub", ignore_errors=True)
    pinned = {}
    entries = None
    for root, dirs, files in os.walk(pkg):
        rel = os.path.relpath(root, pkg)
        os.makedirs(os.path.join(out, rel), exist_ok=True)
        for f in files:
            src = os.path.join(root, f)
            dst = os.path.join(out, rel, f)
            if a.skip_gate_files and rel == "." and GATE_FILES.match(f):
                print(f"{f}: a gate file, left out")
                continue
            if rel.split(os.sep)[0] == "parameter":
                entries = entries if entries is not None else snapshot_entries(a.hub)
                st = os.stat(src)
                snap = entries.get((st.st_dev, st.st_ino))
                if snap is None and a.pin_lock:
                    snap = pin(src, f, a.pin_lock, out + ".hub", pinned, pkg)
                if snap is None:
                    sys.exit(f"hf_shadow: {os.path.join(rel, f)} is no file of the Hugging Face cache (no snapshot entry with its inode under {a.hub})")
                os.symlink(snap, dst)
                print(f"{os.path.join(rel, f)} -> {snap}")
            elif rel == "." and f == "model.json" and a.keep_presets:
                card = json.load(open(src, encoding="utf-8"))
                prev = json.load(open(a.keep_presets, encoding="utf-8")).get("presets") or {}
                kept = [k for k in prev if k not in (card.get("presets") or {})]
                card["presets"] = {**(card.get("presets") or {}), **{k: prev[k] for k in kept}}
                with open(dst, "w", encoding="utf-8") as fh:
                    json.dump(card, fh, indent=1)
                    fh.write("\n")
                print(f"model.json: presets kept from {a.keep_presets}: {', '.join(kept) or 'none'}")
            else:
                os.symlink(src, dst)
    if a.pin_lock:
        with open(out + ".origins", "w", encoding="utf-8") as fh:
            fh.write(" ".join(f"--origin={n}={d}" for n, d in sorted(pinned.items())) + "\n")


GATE_FILES = re.compile(r"^model_(target|depth\d+|d\d+)\.json$")


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 24), b""):
            h.update(chunk)
    return h.hexdigest()


def pin(src, fname, lockp, hub, pinned, pkg=None):
    """The snapshot entry (in HUB, created) for SRC pinned by LOCK's entry @ORIGIN/FNAME (same size and sha256), or for a
    file the lock does not have by its SOURCE.txt checked against Hugging Face (pin_new); else exit."""
    lock = json.load(open(lockp, encoding="utf-8"))
    hits = [e for e in lock.get("files", []) if e.get("origin", "").startswith("@") and e["origin"].split("/", 1)[1] == fname]
    if not hits:
        name, req, got = pin_new(src, fname, lock, lockp, pkg)
    else:
        if len(hits) != 1:
            sys.exit(f"hf_shadow: {fname}: {len(hits)} entries of that name in {lockp} (need exactly 1)")
        e = hits[0]
        name = e["origin"][1:].split("/", 1)[0]
        req = ((lock.get("origins") or {}).get(name) or {}).get("requested") or {}
        if req.get("kind") != "hf" or not req.get("repository") or not req.get("revision"):
            sys.exit(f"hf_shadow: {fname}: origin {name} in {lockp} is not a pinned hf repository")
        if os.path.getsize(src) != e.get("size"):
            sys.exit(f"hf_shadow: {fname}: size {os.path.getsize(src)} differs from the lock's {e.get('size')}")
        got = sha256(src)
        if got != e.get("sha256"):
            sys.exit(f"hf_shadow: {fname}: sha256 {got} differs from the lock's {e.get('sha256')}")
    if pinned.get(name) and not pinned[name].endswith(os.path.join(f"models--{req['repository'].replace('/', '--')}", "snapshots", req["revision"])):
        sys.exit(f"hf_shadow: {fname}: origin {name} would name two repositories or revisions")
    org, repo = req["repository"].split("/", 1)
    snapdir = os.path.join(hub, f"models--{org}--{repo}", "snapshots", req["revision"])
    os.makedirs(snapdir, exist_ok=True)
    entry = os.path.join(snapdir, fname)
    os.symlink(os.path.realpath(src), entry)
    pinned[name] = snapdir
    print(f"{fname}: pinned by {os.path.basename(lockp) if hits else 'SOURCE.txt + Hugging Face'} to {req['repository']}@{req['revision'][:8]} as origin {name} (sha256 {got[:12]} matches)")
    return entry


def remote_info(repo, rev, fname):
    """(size, sha256) of REPO@REV/FNAME on Hugging Face (its LFS pointer), or None. HF_SHADOW_REMOTE: a JSON file
    {"REPO@REV/FNAME": {"size", "sha256"}} instead of the network (tests)."""
    fake = os.environ.get("HF_SHADOW_REMOTE")
    if fake:
        e = json.load(open(fake, encoding="utf-8")).get(f"{repo}@{rev}/{fname}")
        return (e["size"], e["sha256"]) if e else None
    from huggingface_hub import HfApi
    for p in HfApi().get_paths_info(repo, [fname], revision=rev):
        lfs = getattr(p, "lfs", None)
        if getattr(p, "path", None) == fname and lfs is not None:
            return (lfs.size if getattr(lfs, "size", None) is not None else p.size, lfs.sha256)
    return None


def pin_new(src, fname, lock, lockp, pkg):
    """(origin name, {"repository", "revision"}, sha256) of a parameter file the previous lock does not have."""
    real = os.path.realpath(src)
    source = os.path.join(os.path.dirname(real), "SOURCE.txt")
    m = re.match(r"\s*([\w.-]+/[\w.-]+)@([0-9a-f]{40})\b", open(source, encoding="utf-8").read()) if os.path.isfile(source) else None
    if not m:
        sys.exit(f"hf_shadow: {fname}: 0 entries of that name in {lockp} and no SOURCE.txt (REPO@REVISION) next to {real}")
    repo, rev = m.groups()
    info = remote_info(repo, rev, fname)
    if info is None:
        sys.exit(f"hf_shadow: {fname}: not an LFS file of {repo}@{rev[:8]} on Hugging Face (from {source})")
    size, want = info
    if os.path.getsize(src) != size:
        sys.exit(f"hf_shadow: {fname}: size {os.path.getsize(src)} differs from {repo}@{rev[:8]}'s {size}")
    got = sha256(src)
    if got != want:
        sys.exit(f"hf_shadow: {fname}: sha256 {got} differs from {repo}@{rev[:8]}'s {want}")
    same = [n for n, o in (lock.get("origins") or {}).items() if ((o or {}).get("requested") or {}).get("repository") == repo]
    if same:
        prev = (lock["origins"][same[0]].get("requested") or {}).get("revision")
        if prev != rev:
            sys.exit(f"hf_shadow: {fname}: {repo}@{rev[:8]} (SOURCE.txt) but the previous release's origin {same[0]} is {repo}@{str(prev)[:8]}")
        name = same[0]
    else:
        pname = param_name(pkg, fname)
        if not pname:
            sys.exit(f"hf_shadow: {fname}: no parameter of {pkg}/model.json loads parameter/{fname}")
        name = "drafter" if pname in ("draft", "drafter") else pname
    return name, {"repository": repo, "revision": rev}, got


def param_name(pkg, fname):
    """The model.json parameter (model, drafter, projector, ...) whose files include parameter/FNAME."""
    try:
        model = json.load(open(os.path.join(pkg, "model.json"), encoding="utf-8"))
    except (OSError, ValueError, TypeError):
        return None
    for variant in (model.get("variants") or {}).values():
        for service in (variant.get("services") or {}).values():
            for pname, param in (service.get("parameters") or {}).items():
                if any(f.get("path") == f"parameter/{fname}" for f in param.get("files", [])):
                    return pname
    return None


if __name__ == "__main__":
    main()
