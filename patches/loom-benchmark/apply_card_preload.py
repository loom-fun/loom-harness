"""Patch the loom-benchmark card generator: no --parameter_mode=preload in the Quick start for hrx-loom 0.3 or later (2026-11-28).

hrx-loom 0.3.0's loom-serve takes --parameter_mode=file|direct only (default file); "preload" is rejected at startup,
so a card that printed it gave a Quick start that does not start. Its default mode serves a 35B-A3B package under the
stock 8 MiB RLIMIT_MEMLOCK (rig3, 2026-11-28: t136 ready and answering with ulimit -S -l 8192), so the stock-host
workaround line (systemd-run / ulimit -l, for ROCm/hrx-system#3332 on 0.2) is not printed for 0.3 either.
The package's hrx-loom is llm_config.json "sdk", else the generator's (what the card's Quick start installs).
Packages on hrx-loom 0.2 or older are unchanged.

card_lib.py: quick_start and recorded_quick_start drop the flag for such a package (make_info.py build records
quick_start in info.json, the README renders it), so the flag note under the commands goes too.
render_card.py: the stock-host line is not printed for such a package.

usage: python3 apply_card_preload.py DIR   (the card scripts directory to patch in place)
"""
import os
import sys

d = sys.argv[1]


def patch(name, pairs):
    p = os.path.join(d, name)
    s = open(p).read()
    for a, b in pairs:
        assert s.count(a) == 1, f"{name}: anchor not found once: {a[:70]!r}"
        s = s.replace(a, b)
    open(p, "w").write(s)
    print("patched", p)


patch("card_lib.py", [
    ('''def card_serve_args(gpu, weight_bytes=None):''',
     '''def no_preload(facts):
    """True when the package's hrx-loom (llm_config.json "sdk", else the generator's) is 0.3 or later: its loom-serve has no
    --parameter_mode=preload (file|direct only; the default, file, serves under the stock 8 MiB memlock)."""
    for pin in (facts.get("sdk"), (facts.get("generator") or {}).get("hrx_loom")):
        m = re.match(r"(\\d+)\\.(\\d+)", pin.get("hrx_loom") or "") if isinstance(pin, dict) else None
        if m:
            return (int(m.group(1)), int(m.group(2))) >= (0, 3)
    return False


def card_serve_args(gpu, weight_bytes=None):'''),
    ('''    return {"preset": gpu_preset(facts, gpu) or (facts.get("presets") or [None])[0], "device": QUICK_START_DEVICE, "args": args}''',
     '''    if no_preload(facts):
        args = [a for a in args if a != PRELOAD_FLAG]
    return {"preset": gpu_preset(facts, gpu) or (facts.get("presets") or [None])[0], "device": QUICK_START_DEVICE, "args": args}'''),
    ('''    return ((info.get("devices") or {}).get(gpu) or {}).get("quick_start") or quick_start(info, facts, gpu)''',
     '''    qs = ((info.get("devices") or {}).get(gpu) or {}).get("quick_start") or quick_start(info, facts, gpu)
    if no_preload(facts) and PRELOAD_FLAG in qs.get("args", []):   # a card recorded before the package moved to hrx-loom 0.3
        qs = {**qs, "args": [a for a in qs["args"] if a != PRELOAD_FLAG]}
    return qs'''),
])

patch("render_card.py", [
    ('''                      TIMED, PRELOAD_FLAG, preload_mode, card_gpus,''',
     '''                      TIMED, PRELOAD_FLAG, no_preload, preload_mode, card_gpus,'''),
    ('''        if (preload_mode(g, facts.get("weight_bytes")) is None or "serve_args" in (info["devices"].get(g) or {})''',
     '''        if (no_preload(facts) or preload_mode(g, facts.get("weight_bytes")) is None or "serve_args" in (info["devices"].get(g) or {})'''),
])
