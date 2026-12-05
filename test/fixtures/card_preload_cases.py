"""Known-answer cases for patches/loom-benchmark/new/card (apply_card_preload.py): no --parameter_mode=preload in the Quick
start of a package on hrx-loom 0.3 or later; 0.2 packages unchanged. usage: card_preload_cases.py NEW_CARD_DIR SKILLS_DIR"""
import os
import shutil
import sys
import tempfile

new, skills = sys.argv[1], sys.argv[2]
tmp = tempfile.mkdtemp()
card = os.path.join(tmp, "loom-benchmark", "scripts", "card")
os.makedirs(card)
for f in os.listdir(new):
    shutil.copy(os.path.join(new, f), card)
shutil.copy(os.path.join(skills, "loom-benchmark", "scripts", "card", "info_schema.json"), card)
os.symlink(os.path.join(skills, "loom-kb"), os.path.join(tmp, "loom-kb"))
sys.path.insert(0, card)
import card_lib as C  # noqa: E402

bad = 0


def check(name, ok):
    global bad
    print("OK  " if ok else "FAIL", name)
    bad += not ok


def facts(sdk=None, gen=None, wb=23_000_000_000):
    f = {"memory_bytes": 30_000_000_000, "weight_bytes": wb, "presets": ["chat"], "preset": "chat", "serve": {"args": ["--pool_backing=fixed"]}}
    if sdk:
        f["sdk"] = {"hrx_loom": sdk, "source": "pypi"}
    if gen:
        f["generator"] = {"hrx_loom": {"hrx_loom": gen, "source": "pypi"}}
    return f


check("0.3.0 sdk: no preload", C.no_preload(facts("0.3.0")))
check("0.10.1 sdk: no preload", C.no_preload(facts("0.10.1")))
check("0.2.0 sdk: preload kept", not C.no_preload(facts("0.2.0")))
check("generator 0.3.0, no sdk: no preload", C.no_preload(facts(gen="0.3.0")))
check("sdk wins over generator", not C.no_preload(facts("0.2.0", gen="0.3.0")))
check("no version: unchanged", not C.no_preload(facts()))
info = {"devices": {}}
for g in ("strix-halo", "radeon-r9700"):
    old = C.quick_start(info, facts("0.2.0"), g)["args"]
    new03 = C.quick_start(info, facts("0.3.0"), g)["args"]
    check(f"{g}: 0.2 Quick start preloads (as before)", C.PRELOAD_FLAG in old)
    check(f"{g}: 0.3 Quick start has no preload, other flags kept", C.PRELOAD_FLAG not in new03 and new03 == [a for a in old if a != C.PRELOAD_FLAG] and "--pool_backing=fixed" in new03)
    rec = {"devices": {g: {"quick_start": {"preset": "chat", "device": C.QUICK_START_DEVICE, "args": ["--pool_backing=fixed", C.PRELOAD_FLAG]}}}}
    check(f"{g}: a recorded preload is dropped for 0.3", C.recorded_quick_start(rec, facts("0.3.0"), g)["args"] == ["--pool_backing=fixed"])
    check(f"{g}: a recorded preload is kept for 0.2", C.PRELOAD_FLAG in C.recorded_quick_start(rec, facts("0.2.0"), g)["args"])
sys.exit(1 if bad else 0)
