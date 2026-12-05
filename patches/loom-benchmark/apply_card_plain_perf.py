"""Patch the loom-benchmark card renderer: the headline performance table shows only the number (2026-11-30, user request).

A Loom cell like `54.2 † [54.0, 54.4] (95% CI) (acceptance 20 %)` becomes `54.2`: no confidence interval, no acceptance
suffix, no stale mark (†) and no session footnote mark. The footnotes that explained those marks go with them (the
per-session "¹ Measured ..." lines, the "† Measured on programs other than this repository's" line, and the confidence
interval line unless the content-class table, which still shows intervals, has one). Everything else is unchanged: the
baseline, margin, roofline and extra-backend columns, the drafted-tokens-accepted row (its value, without marks), the
roofline note (which names each row's acceptance), REPORT.md.

usage: python3 apply_card_plain_perf.py DIR   (the card scripts directory to patch in place, after apply_card_preload.py)
"""
import os
import sys

d = sys.argv[1]
p = os.path.join(d, "render_card.py")
s = open(p).read()
pairs = [
    ('''    pkey = (sessions[primary]["source"], sessions[primary]["date"]) if primary is not None else None
    notes = []
''', ""),
    ('''    stale = stale_metrics(view, here, kind, feats)
''', ""),
    ('''
    def marked(key, v, i, stale_keys):
        """A value with its session's footnote mark (sessions other than the primary one) and the stale mark."""
        out = num(key, v)
        if i is not None and (sessions[i]["source"], sessions[i]["date"]) != pkey:
            nk = (sessions[i]["source"], sessions[i]["date"])
            if nk not in notes:
                notes.append(nk)
            out += f" {mark(notes.index(nk) + 1)}"
        return out + (f" {STALE}" if key in stale_keys else "")
''', ""),
    ('''        loom = marked(key, m.get("loom"), i, stale) + interval_text(m)
        if facts["spec"] and key in ("decode", "decode_2k", "decode_32k", "streams4_drafted") and m.get("loom") is not None:
            loom += (f" (acceptance {pct_of(m['acceptance'])})" if m.get("acceptance") is not None else " (acceptance not recorded)")
''', '''        loom = num(key, m.get("loom"))   # the number only: no interval, acceptance or marks
'''),
    ('''    if any(m.get("loom_ci") for m, _ in rows.values()):
        L.append("- Confidence intervals: 95% percentile bootstrap over independent session medians (2000 resamples, seed 0); approximate with small session counts. Duplicate evidence does not add sessions.")
    else:
        L.append("- Confidence interval not available: fewer than three recorded independent compatible sessions.")
''', '''    if any(m.get("loom_ci") for m, _ in content_class_metrics(view).values()):   # only the content-class table shows intervals
        L.append("- Confidence intervals: 95% percentile bootstrap over independent session medians (2000 resamples, seed 0); approximate with small session counts. Duplicate evidence does not add sessions.")
'''),
    ('''    for i, (sid, date) in enumerate(notes, 1):
        s = sources[sid]
        L.append(f"- {mark(i)} Measured {text(date)}; device {device_text(s['device'])}; hrx-loom {sdk_text(s['hrx_loom'])}; "
                 f"source: {src_text(s)}.")
''', ""),
    ('''    for sha in sorted(set(stale.values())):
        L.append(f"- {STALE} Measured on programs other than this repository's (sha256 {short(sha)}, this repository's "
                 f"{short(here)}): the value describes another build of the package until a session re-measures it.")
''', ""),
]
for a, b in pairs:
    assert s.count(a) == 1, f"render_card.py: anchor not found once: {a[:70]!r}"
    s = s.replace(a, b)
open(p, "w").write(s)
print("patched", p)
