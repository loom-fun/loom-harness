"""Patch the loom-benchmark scripts: a decode_code card row, and the card names Inkling's drafter DSpark (2026-11-30, user request).

decode_code ("decode tok/s, code prompt"): 1-stream decode of a fixed code-generation prompt, the card's prose decode rows'
counterpart for code, where drafting accepts more tokens.
  perf.py: every plain run times one more request after decode_2k, CODE (the card's content-class code prompt, the LRU cache
    of devtest/card/measure_classes.py), 300 tokens, on Loom and on llama.cpp alike (same prompt, the same --thinking, each
    engine's own drafting: llama.cpp none on these cards). Logged as decode_tps_code, with its acceptance (Loom) like
    decode_tps: one sample per run, the same retry rule.
  make_info.py: perf reads decode_tps_code into the decode_code metric (sessions, medians, acceptance as decode); roofline
    gives it a ceiling only when a session measured it (the short-decode ceiling, drafted with the row's own acceptance:
    verify passes x (1 + acceptance x depth)).
  card_lib.py: the row after the prose decode rows (METRICS), its roofline metric (decode_tps) and drafted-row shape.
  render_card.py: the row is shown only when a session measured it (cards measured before it render as they did); with it
    the methodology's drafting line names decode_code and the rows legend explains it.
Schema: info.json metrics are open (additionalProperties), so loom-card/3 still validates old and new files.

DSpark: Inkling-2-Mini's drafter is DSpark (DFlare layers plus a Markov head, llm_config.json draft.dspark_inkling2 / a
dspark-*.gguf) served through the dflash path (draft.kind "dflash"), and the card called it DFlash. card_lib.drafter_setting
names it "dspark" (METHOD: DSpark) for make_info.py build (features, roofline, tags); render_card.py takes the method a card's
info.json features record, so a card renders as it was built until make_info.py rebuilds it.

usage: python3 apply_card_decode_code.py DIR   (DIR/perf.py and DIR/card/{card_lib,make_info,render_card}.py, patched in place,
       after apply_card_preload.py and apply_card_plain_perf.py)
"""
import os
import sys

d = sys.argv[1]


def patch(name, pairs):
    p = os.path.join(d, name)
    s = open(p).read()
    for a, b, *n in pairs:
        n = n[0] if n else 1
        assert s.count(a) == n, f"{name}: anchor not found {n}x: {a[:70]!r}"
        s = s.replace(a, b)
    open(p, "w").write(s)
    print("patched", p)


patch("perf.py", [
    ('''  decode_tps_2k     256-token generation after a 2k document (decode with KV in use)
''', '''  decode_tps_2k     256-token generation after a 2k document (decode with KV in use)
  decode_tps_code   300-token answer to a fixed code-generation prompt (CODE), one request per run like decode_tps:
                    the card's decode_code row (drafting accepts more tokens on code than on prose)
'''),
    ('''ESSAY = "Write a detailed 300-word essay about the history of the printing press."
''', '''ESSAY = "Write a detailed 300-word essay about the history of the printing press."
# decode_code: the card's content-class code prompt (devtest/card/measure_classes.py), long enough for 300 tokens of code
CODE = ("Write a complete Python implementation of an LRU cache with get and put methods, type hints, docstrings and unit "
        "tests. Output only Python code.")
'''),
    ('''        out["decode_tps_2k"] = round(out["decode_tps_2k"], 2)
''', '''        out["decode_tps_2k"] = round(out["decode_tps_2k"], 2)
    out["decode_tps_code"] = decode("decode_tps_code", f"[{nonce} code] " + CODE, 300)
'''),
])

patch("card/card_lib.py", [
    ('''    ("decode_32k", "decode tok/s, 32k context"),
''', '''    ("decode_32k", "decode tok/s, 32k context"),
    ("decode_code", "decode tok/s, code prompt"),
'''),
    # decode_code first: the inverse map (make_info.py refused_tokens) keeps decode_tps -> decode
    ('''ROOFLINE_METRIC = {"decode": "decode_tps",''', '''ROOFLINE_METRIC = {"decode_code": "decode_tps", "decode": "decode_tps",'''),
    ('''DRAFTED_ROWS = {"decode": (0, 1),''', '''DRAFTED_ROWS = {"decode": (0, 1), "decode_code": (0, 1),'''),
    ('''METHOD = {"dflash": "DFlash",''', '''METHOD = {"dflash": "DFlash", "dspark": "DSpark",'''),
    ('''    return draft.get("kind") or "draft", int(depth)
''', '''    kind = draft.get("kind") or "draft"
    if kind == "dflash" and (draft.get("dspark_inkling2") or os.path.basename(str(draft.get("gguf") or "")).lower().startswith("dspark")):
        kind = "dspark"   # Inkling's DSpark drafter (DFlare layers plus a Markov head) runs on the dflash path: name what it is
    return kind, int(depth)
'''),
    ('''    if kind == "decision" and key in ("decode", "decode_2k", "decode_32k", "streams4",''',
     '''    if kind == "decision" and key in ("decode", "decode_2k", "decode_32k", "decode_code", "streams4",'''),
])

patch("card/make_info.py", [
    ('''DECODE = (("decode_tps", "decode"), ("decode_tps_2k", "decode_2k"), ("decode_tps_32k", "decode_32k"))''',
     '''DECODE = (("decode_tps", "decode"), ("decode_tps_2k", "decode_2k"), ("decode_tps_32k", "decode_32k"), ("decode_tps_code", "decode_code"))'''),
    ('''    skip = over_context({"performance": {"sessions": all_sessions}}, a.served_context or native_context(facts["features"]))
''', '''    skip = over_context({"performance": {"sessions": all_sessions}}, a.served_context or native_context(facts["features"]))
    if not any("decode_code" in s["metrics"] for s in all_sessions):   # measured before the row existed: no row, no ceiling
        skip = set(skip) | {"decode_code"}
'''),
])

patch("card/render_card.py", [
    ('''SHORT = {"decode": "decode", "decode_2k": "decode at 2k", "decode_32k": "decode at 32k",''',
     '''SHORT = {"decode": "decode", "decode_2k": "decode at 2k", "decode_32k": "decode at 32k", "decode_code": "decode of code",'''),
    ('''def methodology_other(base, spec, drafter, values, runs_c4, measured, cross=None):
''', '''def drafted_rows(code):
    """The 1-stream rows the drafting line names (decode_code when the card has that row)."""
    return "decode, decode_2k, decode_32k" + (", decode_code" if code else "") + ", prefill"


def code_legend(code, spec):
    """The rows legend's decode_code entry, when the card has that row."""
    return ("; decode_code = decode of a code-generation prompt" + ("; drafting helps more on code" if spec else "")) if code else ""


def methodology_other(base, spec, drafter, values, runs_c4, measured, cross=None, code=False):
'''),
    ('''               "prefill_Nk = prompt processing of an N k-token prompt; streams4 = 4-stream aggregate decode."]
''', '''               "prefill_Nk = prompt processing of an N k-token prompt; streams4 = 4-stream aggregate decode" + code_legend(code, spec) + "."]
'''),
    ('''f"- Drafting, 1-stream rows (decode, decode_2k, decode_32k, prefill): {draft}''',
     '''f"- Drafting, 1-stream rows ({drafted_rows(code)}): {draft}''', 2),
    ('''               "prefill_Nk = prompt processing of an N k-token prompt; streams4 = 4-stream aggregate decode. A margin within "
''', '''               "prefill_Nk = prompt processing of an N k-token prompt; streams4 = 4-stream aggregate decode" + code_legend(code, spec) + ". A margin within "
'''),
    ('''           "prefill_Nk = prompt processing of an N k-token prompt; streams4 = 4-stream aggregate decode. A margin within "
''', '''           "prefill_Nk = prompt processing of an N k-token prompt; streams4 = 4-stream aggregate decode" + code_legend(code, spec) + ". A margin within "
'''),
    ('''def methodology(base, extra, spec, drafter, values, runs_c4, machine=False, cross=None, measured=True, repo=None, local=False, wall=False, wall_drafted=False):''',
     '''def methodology(base, extra, spec, drafter, values, runs_c4, machine=False, cross=None, measured=True, repo=None, local=False, wall=False, wall_drafted=False, code=False):'''),
    ('''        return methodology_other(base, spec, drafter, values, runs_c4, measured, cross)
''', '''        return methodology_other(base, spec, drafter, values, runs_c4, measured, cross, code)
'''),
    ('''            feats[k] = {"status": v["status"], "value": v.get("value")}
''', '''            feats[k] = {"status": v["status"], "value": v.get("value")}
    sd = feats.get("speculative_decoding") or {}
    if facts["spec"] and sd.get("status") == "yes" and (sd.get("value") or {}).get("method"):
        facts["spec"] = (sd["value"]["method"], facts["spec"][1])   # the drafter as the card's info.json names it, the same in every line
'''),
    ('''    for key, label in METRICS:
        if not metric_applies(key, kind, feats, view, ctx):
''', '''    for key, label in METRICS:
        if key == "decode_code" and key not in shown:   # a card measured before the row existed renders as it did
            continue
        if not metric_applies(key, kind, feats, view, ctx):
'''),
    ('''info.get("repo"), local, wall, wall_drafted),
''', '''info.get("repo"), local, wall, wall_drafted, "decode_code" in rows),
'''),
])
