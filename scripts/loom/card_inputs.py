"""The card inputs for the package a finish publishes (commands.finish.card-evidence).

    card_inputs.py PKG --workspace WS --prev-info PREV.json [--info-out OUT.json] [--evidence-out LIST]
                   [--files-to DIR ...] [--files-from DIR ...] [--skills DIR]
    card_inputs.py PKG --check INFO.json [--skills DIR]

The card was rebuilt from the previous pub/info.json, so its performance section could show values measured on older
programs as if they were this package's. This picks the inputs measured on PKG's own programs (programs_sha256 is the
skill's card_lib.programs_sha256, the same function make_info.py records with --package):

  - the newest WS/card/bench_*/ whose ev_perf.json session recorded PKG's programs (newest: the session's date, then
    ev_perf.json's mtime): its ev_perf.json, and its ev_roofline.json unless that one names other programs;
  - WS/card/pub_candidate/info.json when every Loom value its card shows was measured on PKG's programs, else PREV.json.

stdout: one JSON line {programs_sha256, from_info, evidence, matched_bench, perf: current|carried, info_out, changes}.
evidence omits ev_perf.json when from_info already holds that session (a second copy would only duplicate it).

--info-out OUT.json: from_info, rewritten so that no Loom value of other programs reads as current, and validated
(card_lib.require_valid); build with --from-info OUT.json. The skill's own label for such a value is the card's stale
mark (card_lib.stale_metrics: a session that recorded other programs gets "† Measured on programs other than this
repository's (sha256 ...): ... until a session re-measures it"), so those sessions are kept as they are: carried and
labelled. make_info.py has no other carried marking (remeasure.carried_programs is an equivalence proof that makes
sessions stand FOR this package; it is never written here). What the card cannot label is removed:
  - a session that recorded no programs: dropped (a session holding llama.cpp values keeps them, without its Loom values);
  - content-class rows (session content_classes) of other programs: the card shows them unmarked, so they are dropped;
  - a remeasure block about another package (make_info.py keeps one only for its own package).
The llama.cpp values (baseline, baseline_runs, baseline_from, ...) and the baseline pin are never changed.
--evidence-out LIST: the evidence paths, one per line (for `--evidence ... $(cat LIST)`).
--files-to DIR ...: copy the package-relative files from_info's card names (card.raw_runs, card.reproduce_script; a
curated pub_candidate has them) into each DIR (the directory the card is rendered in, the package published), from
from_info's directory or a --files-from DIR: render_card.py refuses a card whose files are missing.

--check INFO.json: exit 1 when a Loom value the card shows (performance rows and content-class rows) was measured on
programs other than PKG's (or on unrecorded programs) and the card does not label it (an unlabelled mismatch).

The skill is found with --skills DIR (the .agents/skills directory) or $LOOM_SKILLS.
"""
import argparse
import copy
import glob
import json
import os
import shutil
import sys

sys.dont_write_bytecode = True   # the skill is another checkout: importing card_lib must not write into it


def card_scripts(skills):
    d = os.path.join(skills or "", "loom-benchmark", "scripts", "card")
    if not os.path.isfile(os.path.join(d, "card_lib.py")):
        sys.exit(f"card_inputs: card_lib.py not found under {d!r}: pass --skills (the .agents/skills directory) or set LOOM_SKILLS")
    return d


def load_card_lib(skills):
    d = card_scripts(skills)
    sys.path.insert(0, d)
    sys.path.insert(0, os.path.dirname(d))
    import card_lib  # noqa: E402
    return card_lib


def short(sha):
    return (sha or "unrecorded")[:12]


def proven(dev, sha):
    """The programs whose sessions stand for SHA on this GPU: SHA, plus what a remeasure block about SHA covers."""
    rm = dev.get("remeasure") or {}
    if rm.get("programs_sha256") == sha:
        return {sha, rm.get("compared_programs"), *rm.get("carried_programs", [])} - {None}
    return {sha}


def shown_values(L, info, gpu):
    """[(row, Loom value, session)] the card shows for GPU: card_metrics (the table) and content_class_metrics."""
    view = L.gpu_view(info, gpu)
    sessions = (view.get("performance") or {}).get("sessions", [])
    out = [(k, m.get("loom"), sessions[i]) for k, (m, i) in L.card_metrics(view).items()]
    cls = [s for s in sessions if s.get("content_classes")]
    out += [(f"content class {k}", m.get("loom"), cls[i]) for k, (m, i) in L.content_class_metrics(view).items()]
    return [(k, v, s) for k, v, s in out if v is not None]


def unlabelled(L, info, sha):
    """The Loom values the card shows as current although measured on other (or unrecorded) programs."""
    info = L.normalize(info)
    errs = []
    for gpu, dev in (info.get("devices") or {}).items():
        same = proven(dev, sha)
        stale = L.stale_metrics(L.gpu_view(info, gpu), sha)   # what the card marks (render_card.py: the † footnote)
        for key, value, s in shown_values(L, info, gpu):
            p = s.get("programs_sha256")
            if p in same or (not key.startswith("content class") and key in stale):
                continue
            errs.append(f"{gpu} {key}: Loom {value} measured on programs {short(p)} ({s.get('date')}), "
                        f"this package's {short(sha)}, not labelled as carried")
    return errs


def carries(L, info, sha):
    """Whether every Loom value INFO's card shows was measured on SHA (and it shows one)."""
    info = L.normalize(info)
    vals = [s.get("programs_sha256") for gpu, dev in (info.get("devices") or {}).items()
            for _, _, s in shown_values(L, info, gpu)]
    return bool(vals) and all(p == sha for p in vals)


def strip_loom(metric):
    """A metric with only its llama.cpp side (the baseline keys as measured) and no Loom value."""
    out = {k: v for k, v in metric.items() if k.startswith("baseline") or k == "workload"}
    if (metric.get("measurements") or {}).get("baseline"):
        out["measurements"] = {"baseline": metric["measurements"]["baseline"]}
    out["loom"] = None
    return out


def has_baseline(metric):
    return any(metric.get(k) is not None for k in ("baseline", "baseline_runs", "baseline_from"))


def is_local_gate_session(session, sources):
    """True for the 1-metric spec_acceptance session emitted by `make_info.py gates --source-kind local`."""
    metrics = session.get("metrics") or {}
    if set(metrics) != {"spec_acceptance"} or has_baseline(metrics["spec_acceptance"]):
        return False
    runs = session.get("runs") or {}
    if runs.get("decode_prefill") is not None or runs.get("streams4") is not None:
        return False
    if session.get("commands"):
        return False
    src = session.get("source")
    src = sources.get(src) if isinstance(src, str) else src
    return (src or {}).get("kind") == "local"


def gate_session_gpus(L, path):
    """GPUs for which a gates evidence file carries a replacement spec_acceptance session."""
    if not path or not os.path.isfile(path):
        return set()
    ev = L.load_json(path)
    s = (ev.get("performance") or {}).get("session") or {}
    if set((s.get("metrics") or {})) == {"spec_acceptance"}:
        return {ev.get("gpu") or "strix-halo"}
    return set()


def label(L, info, sha, replace_gate_gpus=()):
    """(info rewritten so no Loom value of other programs reads as current, [what changed])."""
    info = copy.deepcopy(L.normalize(info))
    sources = info.get("sources") or {}
    replace_gate_gpus = set(replace_gate_gpus)
    changes = []
    # A card this pipeline builds publishes a generated REPORT.md (hf_push_dev refuses an attached one): a previous card
    # with a hand-written report (the published Qwen3.6 main, loom-factory 2026-10-28) must not pass "attached" on.
    if info.get("report") == "attached":
        info["report"] = "generated"
        changes.append("report: attached (the previous card's hand-written REPORT.md) -> generated")
    for gpu, dev in (info.get("devices") or {}).items():
        rm = dev.get("remeasure")
        if rm and rm.get("programs_sha256") != sha:
            dev.pop("remeasure")
            changes.append(f"{gpu}: dropped the remeasure block about programs {short(rm.get('programs_sha256'))}")
        same = proven(dev, sha)
        perf = dev.get("performance")
        if not perf:
            continue
        keep = []
        dropped_gate = 0
        for s in perf.get("sessions", []):
            if gpu in replace_gate_gpus and is_local_gate_session(s, sources):
                dropped_gate += 1
                continue
            p = s.get("programs_sha256")
            if p in same:
                keep.append(s)
                continue
            if s.get("content_classes"):
                s = {k: v for k, v in s.items() if k != "content_classes"}
                changes.append(f"{gpu}: dropped the content-class rows of programs {short(p)} ({s.get('date')})")
            if p:   # recorded: the card marks its values (stale_metrics) as measured on programs p
                keep.append(s)
                continue
            base = {k: m for k, m in s["metrics"].items() if has_baseline(m)}
            if base:
                keep.append(dict(s, metrics={k: strip_loom(m) for k, m in base.items()}))
                changes.append(f"{gpu}: dropped the Loom values of a session on unrecorded programs ({s.get('date')}); "
                               f"its llama.cpp values kept")
            else:
                changes.append(f"{gpu}: dropped a session on unrecorded programs ({s.get('date')}, {', '.join(sorted(s['metrics']))})")
        if dropped_gate:
            changes.append(f"{gpu}: dropped {dropped_gate} prior local gate-only spec_acceptance session(s) replaced by --gates-evidence")
        perf["sessions"] = keep
    return info, changes


def comparable(session, sources):
    """A session's identity as make_info.py build writes it from evidence: date, programs and the Loom values."""
    src = session.get("source")
    src = sources.get(src) if isinstance(src, str) else src
    return json.dumps({"date": session.get("date"), "programs": session.get("programs_sha256"),
                       "kind": (src or {}).get("kind"), "run": (src or {}).get("run"),
                       "loom": {k: [m.get("loom"), m.get("loom_runs")] for k, m in session["metrics"].items()}}, sort_keys=True)


def holds_session(L, info, ev):
    """Whether INFO already holds the performance session of evidence EV (pub_candidate built from that bench)."""
    s = (ev.get("performance") or {}).get("session")
    if not s:
        return False
    want = comparable(s, {})
    info = L.normalize(info)
    return any(comparable(x, info.get("sources") or {}) == want
               for dev in (info.get("devices") or {}).values() for x in (dev.get("performance") or {}).get("sessions", []))


def bench_dirs(L, workspace, sha):
    """[(date, mtime, dir)] of WS/card/bench_*/ whose ev_perf.json session recorded SHA, newest first."""
    out = []
    for d in glob.glob(os.path.join(workspace, "card", "bench_*")):
        p = os.path.join(d, "ev_perf.json")
        if not os.path.isfile(p):
            continue
        try:
            s = (L.load_json(p).get("performance") or {}).get("session") or {}
        except (OSError, ValueError):
            continue
        if s.get("programs_sha256") == sha:
            out.append((s.get("date") or "", os.path.getmtime(p), os.path.abspath(d)))
    return sorted(out, reverse=True)


def copy_card_files(info, sources, targets):
    """Copy the package-relative files the card names into each target directory (from the first source that has
    each); [their names]. A file found nowhere is an error unless every target has it already."""
    card = info.get("card") or {}
    names = list(card.get("raw_runs") or []) + ([card["reproduce_script"]] if card.get("reproduce_script") else [])
    for n in names:
        if os.path.isabs(n) or ".." in n.replace("\\", "/").split("/"):
            sys.exit(f"card_inputs: {n}: not a package-relative path")
        src = next((os.path.join(d, n) for d in sources if os.path.isfile(os.path.join(d, n))), None)
        for t in targets:
            dst = os.path.join(t, n)
            if src is None:
                if not os.path.isfile(dst):
                    sys.exit(f"card_inputs: {n} (named by the card) is in none of {', '.join(sources)}")
                continue
            if os.path.exists(dst) and os.path.samefile(src, dst):
                continue
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.copy2(src, dst)
    return names


def pick(L, a, sha):
    benches = bench_dirs(L, a.workspace, sha)
    bench = benches[0][2] if benches else None
    cand = os.path.join(os.path.abspath(a.workspace), "card", "pub_candidate", "info.json")
    # The curated candidate card is the base whenever it exists, also for a package built after it: its Loom values of
    # other programs are then marked as such (label()), and its raw runs, acknowledgments and hygiene carry over. Before,
    # a newer champion (t103) fell back to the older auto-built card, which lost the curated one and named no raw runs,
    # so the push refused to delete the dev branch's raw/ files.
    use_cand = os.path.isfile(cand)
    from_info = cand if use_cand else os.path.abspath(a.prev_info)
    if not os.path.isfile(from_info):
        sys.exit(f"card_inputs: {from_info} does not exist (the previous card's info.json)")
    info = L.load_info(from_info)
    evidence = []
    if bench:
        ev_perf = os.path.join(bench, "ev_perf.json")
        if not holds_session(L, info, L.load_json(ev_perf)):
            evidence.append(ev_perf)
        roof = os.path.join(bench, "ev_roofline.json")
        if os.path.isfile(roof) and L.load_json(roof).get("programs_sha256") in (None, sha):
            evidence.append(roof)
    out = {"programs_sha256": sha, "from_info": from_info, "evidence": evidence, "matched_bench": bench,
           "perf": "current" if bench or carries(L, info, sha) else "carried"}
    if a.info_out:
        labelled, changes = label(L, info, sha, replace_gate_gpus=gate_session_gpus(L, a.gates_evidence))
        L.require_valid(labelled, a.info_out)
        L.write_json(a.info_out, labelled)
        out["info_out"] = os.path.abspath(a.info_out)
        out["changes"] = changes
        for c in changes:
            print(f"card_inputs: {c}", file=sys.stderr)
    if a.files_to:
        out["files"] = copy_card_files(info, [os.path.dirname(from_info), *a.files_from], a.files_to)
        # The curated card's raw/ ships whole: it also holds helper scripts its info.json does not name (card_block.py,
        # measure_classes.py), and the dev branch already serves them (the push refuses to delete them).
        raw = os.path.join(os.path.dirname(from_info), "raw")
        if use_cand and os.path.isdir(raw):
            for t in a.files_to:
                for f in sorted(os.listdir(raw)):
                    src = os.path.join(raw, f)
                    if os.path.isfile(src):
                        dst = os.path.join(t, "raw", f)
                        os.makedirs(os.path.dirname(dst), exist_ok=True)
                        if not (os.path.exists(dst) and os.path.samefile(src, dst)):
                            shutil.copy2(src, dst)
                        if f"raw/{f}" not in out.setdefault("files", []):
                            out["files"].append(f"raw/{f}")
    if a.evidence_out:
        with open(a.evidence_out, "w", encoding="utf-8") as f:
            f.write("".join(p + "\n" for p in evidence))
    if out["perf"] == "carried":
        print(f"card_inputs: no card/bench_* measured programs {short(sha)}: the card's Loom values stay those of other "
              f"programs, marked as such (not re-measured)", file=sys.stderr)
    print(json.dumps(out, sort_keys=True))


def sdk_identity(venv):
    """The SDK the finish ran on, in the shape card evidence records (card/bench_t68/sdk.json): {hrx_loom, source,
    wheel_sha256, hrx_system_sha}. From {venv}/loom-install.json (written by the skill's install_loom.sh, or by hand
    for a venv installed from a wheel), else the venv's hrx_loom dist-info: its version and, from pip's
    direct_url.json, the wheel's sha256 (source and hrx_system_sha then unknown: null)."""
    keys = ("hrx_loom", "source", "wheel_sha256", "hrx_system_sha")
    rec = os.path.join(venv, "loom-install.json")
    if os.path.isfile(rec):
        with open(rec, encoding="utf-8") as f:
            d = json.load(f)
        return {k: d.get(k) for k in keys}
    dist = sorted(glob.glob(os.path.join(venv, "lib", "python*", "site-packages", "hrx_loom-*.dist-info")))
    if not dist:
        return None
    out = dict.fromkeys(keys)
    out["hrx_loom"] = os.path.basename(dist[-1])[len("hrx_loom-"):-len(".dist-info")]
    try:
        with open(os.path.join(dist[-1], "direct_url.json"), encoding="utf-8") as f:
            h = (json.load(f).get("archive_info") or {}).get("hashes") or {}
        out["wheel_sha256"] = h.get("sha256")
    except (OSError, ValueError):
        pass
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="The card inputs measured on the finished package's programs.")
    ap.add_argument("pkg", help="the package being finished (its program/ directory)")
    ap.add_argument("--skills", default=os.environ.get("LOOM_SKILLS"), help="the .agents/skills directory (default $LOOM_SKILLS)")
    ap.add_argument("--workspace", help="the model workspace (card/bench_*, card/pub_candidate)")
    ap.add_argument("--prev-info", help="the previous card's info.json (from_info when pub_candidate is another build's)")
    ap.add_argument("--gates-evidence", metavar="EV", help="current gates evidence JSON; drops prior local gate-only spec_acceptance sessions on its GPU so REPORT.md never accumulates duplicates")
    ap.add_argument("--info-out", help="write from_info here with Loom values of other programs labelled or dropped")
    ap.add_argument("--evidence-out", help="write the evidence paths here, one per line")
    ap.add_argument("--files-to", nargs="+", metavar="DIR", help="copy the files the card names (raw_runs, reproduce_script) into each DIR")
    ap.add_argument("--files-from", action="append", default=[], metavar="DIR", help="where else to find them (after from_info's directory)")
    ap.add_argument("--check", metavar="INFO", help="fail on a Loom value of other programs the card does not label")
    ap.add_argument("--sdk-json", metavar="OUT", help="write the SDK identity of --venv here (for make_info.py gates --hrx-loom OUT)")
    ap.add_argument("--venv", help="the venv the finish ran on (with --sdk-json)")
    ap.add_argument("--finishdir", help="with --sdk-json: prefer the SDK its gates stage recorded (stages-sdk.json; a resumed finish reuses gates)")
    ap.add_argument("--gates-stage", default="gates-full", help="the finish stage that ran the gates (default gates-full)")
    a = ap.parse_args(argv)
    if a.sdk_json:
        ident = sdk_identity(a.venv or os.environ.get("LOOM_VENV") or "")
        if not ident:
            sys.exit(f"card_inputs --sdk-json: no hrx_loom in {a.venv}")
        rec_path = os.path.join(a.finishdir, "stages-sdk.json") if a.finishdir else None
        if rec_path and os.path.isfile(rec_path):
            with open(rec_path, encoding="utf-8") as f:
                ran = json.load(f).get(a.gates_stage)
            if ran:
                same = lambda x, y: (x.get("hrx_loom"), x.get("wheel_sha256")) == (y.get("hrx_loom"), y.get("wheel_sha256"))
                if not same(ran, ident):
                    sys.exit(f"card_inputs --sdk-json: the gates ({a.gates_stage}) ran on hrx-loom {ran.get('hrx_loom')} "
                             f"(wheel {str(ran.get('wheel_sha256'))[:12]}), the venv is {ident['hrx_loom']} "
                             f"(wheel {str(ident.get('wheel_sha256'))[:12]}): run the finish again without --resume")
                ident = {k: ran.get(k) for k in ("hrx_loom", "source", "wheel_sha256", "hrx_system_sha")}
        with open(a.sdk_json, "w", encoding="utf-8") as f:
            json.dump(ident, f, indent=1, sort_keys=True)
        print(f"card_inputs --sdk-json: hrx-loom {ident['hrx_loom']} ({ident.get('source') or 'source unknown'})", file=sys.stderr)
        return
    L = load_card_lib(a.skills)
    sha = L.programs_sha256(a.pkg)
    if not sha:
        sys.exit(f"card_inputs: {a.pkg} has no program/**/*.loom")
    if a.check:
        errs = unlabelled(L, L.load_info(a.check), sha)
        if errs:
            sys.exit(f"card_inputs --check: {a.check} shows Loom values of other programs as current "
                     f"(unlabelled mismatch):\n  " + "\n  ".join(errs))
        print(f"card_inputs --check: OK {a.check}: every Loom value is of programs {short(sha)} or labelled as another build's")
        return
    if not a.workspace or not a.prev_info:
        ap.error("--workspace and --prev-info are required (or --check INFO)")
    pick(L, a, sha)


if __name__ == "__main__":
    main()
