"""Register a kept trial's environment knobs in the knowledge base, so its package resolves them instead of taking them
from the caller's environment (a build with registered choices set in the environment records generator.dirty_choices,
which publish_package.py and hf_push_dev.py refuse).

    register_choices.py --kb KB_ROOT --slug SLUG --env-json ENV.json --keys k1,k2 --evidence TEXT

KB_ROOT is skills/loom-kb (choices.py, resolve.py). The knobs go into the model node model/SLUG/scope.json (created with a
README when missing): a key some rule of the node already sets is updated in that rule (its evidence extended), others go
into a new rule. Each value is the choice's typed value of the environment spelling in ENV.json. The node is then
checked with resolve.py --lint; on a lint error the node is restored and the script fails. Prints the keys and values set
and each key's previous value in the rule it went into (null: absent), so a demotion can undo exactly this registration
(lib/cleanchoices.ts unregisterChoices).
"""
import argparse
import importlib.util
import json
import os
import shutil
import subprocess
import sys


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def typed(c, raw):
    """The typed value of a choice from its environment spelling."""
    if c.type == "bool":
        enc = getattr(c, "enc", ("1", "0")) or ("1", "0")
        if raw == enc[0]:
            return True
        if (enc[1] is not None and raw == enc[1]) or raw.strip().lower() in ("", "0", "false", "no", "off", "none"):
            return False
        return True
    if c.type == "int":
        return int(raw)
    return raw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--kb", required=True)
    ap.add_argument("--slug", required=True)
    ap.add_argument("--env-json", required=True)
    ap.add_argument("--keys", required=True)
    ap.add_argument("--evidence", required=True)
    a = ap.parse_args()
    ch = load(os.path.join(a.kb, "choices.py"), "choices")
    env = json.load(open(a.env_json))
    by_key = {c.key: c for c in ch.BY_ENV.values()}
    want = {}
    for k in [x for x in a.keys.split(",") if x]:
        c = by_key.get(k)
        if c is None:
            sys.exit(f"register_choices: {k} is not a registered choice with an environment variable")
        if c.env not in env:
            sys.exit(f"register_choices: {k}: the trial's env has no {c.env}")
        want[k] = typed(c, env[c.env])
    d = os.path.join(a.kb, "model", a.slug)
    p = os.path.join(d, "scope.json")
    os.makedirs(d, exist_ok=True)
    backup = p + ".bak-register"
    existed = os.path.exists(p)
    if existed:
        shutil.copy2(p, backup)
        node = json.load(open(p))
    else:
        node = {"scope": f"model/{a.slug}", "match": {"slug": [a.slug]}, "owner": "loom-distro harness", "choices": []}
        if not os.path.exists(os.path.join(d, "README.md")):
            open(os.path.join(d, "README.md"), "w").write(f"# {a.slug}\n\nModel node of the {a.slug} package. Choices registered by the loom-distro harness when a trial that set them was kept; evidence in scope.json.\n")
    rest = dict(want)
    prev = {k: None for k in want}
    for rule in node.setdefault("choices", []):
        hit = {k: v for k, v in rest.items() if k in (rule.get("set") or {})}
        if hit and not rule.get("when"):
            for k in hit:
                prev[k] = rule["set"][k]
            rule["set"].update(hit)
            rule["evidence"] = f"{rule.get('evidence', '')} | {a.evidence}".strip(" |")
            for k in hit:
                rest.pop(k)
    if rest:
        node["choices"].append({"set": rest, "evidence": a.evidence})
    tmp = p + ".tmp"
    json.dump(node, open(tmp, "w"), indent=1)
    open(tmp, "a").write("\n")
    os.replace(tmp, p)
    resolver = os.path.join(a.kb, "resolve.py")
    if os.path.exists(resolver):
        r = subprocess.run([sys.executable, resolver, "--lint"], capture_output=True, text=True, cwd=a.kb)
        if r.returncode != 0 or "0 error(s)" not in (r.stdout + r.stderr):
            if existed:
                shutil.move(backup, p)
            else:
                os.remove(p)
            sys.exit(f"register_choices: the knowledge base lint fails with these choices, node restored:\n{(r.stdout + r.stderr)[-1500:]}")
    if os.path.exists(backup):
        os.remove(backup)
    print(json.dumps({"node": p, "set": want, "prev": prev}))


if __name__ == "__main__":
    main()
