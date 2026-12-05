"""Cases for scripts/loom/timeline.py with a stand-in reader (irpf_trace.py's parse/analyse/chrome/fname interface) and a
stand-in gpu_metrics module. Run by test/profile-timeline.test.ts; prints OK on success."""
import json
import os
import sys
import tempfile
import time
import types

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "..", "scripts", "loom"))
import timeline as TL  # noqa: E402

HZ = 100_000_000  # 10 ns per tick
US = 100  # ticks per microsecond


def capture():
    """Warm-up (prep + a request), the 2.5 s marker pause, then 3 decode steps: kernels with sub-us launch gaps and one
    host gap of 300 us per step between kv_store and prepare."""
    ds, t = [], 0
    def k(name, dur_us, gap_us=0.5, grid=(1, 1, 1)):
        nonlocal t
        t += int(gap_us * US)
        ds.append({"fn": name, "start": t, "end": t + int(dur_us * US), "grid": list(grid)})
        t += int(dur_us * US)
    for _ in range(5):
        k("g_prep", 1000)
    t += 400_000 * US  # 0.4 s: server ready -> warm-up request (shorter than the marker)
    k("g_moe", 100)
    t += 2_500_000 * US  # the marker
    for step in range(3):
        k("g_moe", 100 + 200 * step, gap_us=1 if step == 0 else 300, grid=(4, 1, 1))
        k("g_attn", 20)
        k("g_kv_store", 5)
    fns = {}
    for d in ds:
        fns.setdefault(d["fn"], len(fns))
    p = {"tick_hz": HZ, "functions": {(1, i): {"name": n} for n, i in fns.items()}, "queue_events": [], "dropped": 0,
         "dispatches": [{"executable_id": 1, "function_ordinal": fns[d["fn"]], "start": d["start"], "end": d["end"], "grid": d["grid"]} for d in ds]}
    return p


def fake_reader(p):
    r = types.SimpleNamespace()
    r.parse = lambda path: p
    r.fname = lambda p_, d: p_["functions"][(d["executable_id"], d["function_ordinal"])]["name"]

    def analyse(p_, window=None, top=15, gap_us=5.0):
        ns = 1e9 / p_["tick_hz"]
        ds = sorted(p_["dispatches"], key=lambda d: d["start"])
        t0 = ds[0]["start"]
        if window:
            ds = [d for d in ds if window[0] <= (d["start"] - t0) * ns / 1e6 < window[1]]
        span = (max(d["end"] for d in ds) - ds[0]["start"]) * ns
        busy = sum((d["end"] - d["start"]) * ns for d in ds)  # no overlap in these captures
        gaps = [(b["start"] - a["end"]) * ns for a, b in zip(ds, ds[1:])]
        per = {}
        for d in ds:
            n = r.fname(p_, d)
            x = per.setdefault(n, {"name": n, "count": 0, "total": 0.0, "min": 1e18, "max": 0.0, "grids": set()})
            u = (d["end"] - d["start"]) * ns
            x["count"] += 1; x["total"] += u; x["min"] = min(x["min"], u); x["max"] = max(x["max"], u); x["grids"].add(tuple(d["grid"]))
        rows = sorted(per.values(), key=lambda x: -x["total"])
        return {"dispatches": len(ds), "dropped_records": p_["dropped"], "span_ms": span / 1e6, "gpu_busy_ms": busy / 1e6,
                "gpu_busy_pct": 100 * busy / span, "sum_kernel_ms": busy / 1e6, "idle_ms": (span - busy) / 1e6,
                "idle_in_gaps_ge_threshold_ms": sum(g for g in gaps if g >= gap_us * 1e3) / 1e6,
                "gap_histogram": {}, "mean_gap_us": sum(gaps) / len(gaps) / 1e3 if gaps else 0.0,
                "est_instrumentation_ms": len(ds) * 2.2 / 1e3,
                "functions": [{"name": x["name"], "count": x["count"], "total_ms": x["total"] / 1e6, "mean_us": x["total"] / x["count"] / 1e3,
                               "min_us": x["min"] / 1e3, "max_us": x["max"] / 1e3, "distinct_grids": len(x["grids"])} for x in rows[:top]]}
    r.analyse = analyse
    r.chrome = lambda p_, path, window=None: open(path, "w").write(json.dumps({"window": window}))
    return r


def main():
    p = capture()
    r = fake_reader(p)
    win = TL.marker_window(p)
    assert win is not None and 2905 < win[0] < 2906, win  # prep + 0.4 s + warm-up + the 2.5 s marker: after the marker, not the 0.4 s wait

    d = tempfile.mkdtemp()
    block, tl = TL.summarise(r, os.path.join(d, "x.irpf"), metrics={"samples": 3}, trace=os.path.join(d, "x.trace.json"))
    assert tl["window"] == "after the warm-up marker", tl["window"]
    assert tl["dispatches"] == 9, tl["dispatches"]  # 3 steps x 3 kernels; no prep, no warm-up request
    assert [f["name"] for f in tl["top"]] == ["g_moe", "g_attn", "g_kv_store"]
    moe = tl["top"][0]
    assert (moe["count"], round(moe["min_us"]), round(moe["max_us"]), moe["distinct_grids"]) == (3, 100, 500, 1)
    hg = tl["host_gaps"]
    assert hg["count"] == 2 and abs(hg["total_ms"] - 0.6) < 1e-6, hg
    assert hg["pairs"] == [{"after": "g_kv_store", "before": "g_moe", "count": 2, "total_ms": hg["pairs"][0]["total_ms"]}], hg
    assert tl["metrics"] == {"samples": 3} and json.load(open(tl["trace"]))["window"][0] == win[0]
    # The rebuilt statistics block has the line format lib/profile.ts parseHalStats reads.
    lines = block.split("\n")
    assert lines[0].startswith("IREE HAL device statistics") and lines[1].startswith("  dispatch_function_total=")
    assert lines[2].startswith("  session=1 dispatch g_moe count=3 total=0.900000 ms avg=300.000 us"), lines[2]

    # No marker (an older capture, or a run without the pause): the whole capture, and it says so.
    q = capture()
    for d_ in q["dispatches"]:
        if d_["start"] > 2_000_000 * US:
            d_["start"] -= 2_400_000 * US; d_["end"] -= 2_400_000 * US
    assert TL.marker_window(q) is None
    _, tl2 = TL.summarise(fake_reader(q), "x.irpf")
    assert tl2["window"].startswith("whole capture") and tl2["dispatches"] == 15 and "metrics" not in tl2

    # Sampler: samples a stand-in gpu_metrics until stopped; reports clocks, the limit, power and only the active throttles.
    n = {"i": 0}
    def read(card):
        n["i"] += 1
        return {"system_clock_counter_ns": n["i"], "i": n["i"]}
    def summarise(samples, busy_only=False):
        return {"used": len(samples), "average_gfxclk_frequency": {"mean": 2300, "min": 2100, "max": 2500},
                "current_gfx_maxfreq": {"mean": 2500, "min": 2180, "max": 2900}, "average_socket_power": {"mean": 67000, "min": 64000, "max": 70000},
                "throttle_residency_delta": {"spl": 231, "fppt": 3299, "thm_gfx": 0}}
    gm = types.ModuleType("gm"); gm.find_card = lambda: "/card"; gm.read = read; gm.summarise = summarise
    TL.load = lambda path, name: gm
    s = TL.Sampler("gm.py", interval_s=0.001).start()
    time.sleep(0.05)
    m = s.stop()
    assert m["samples"] >= 3 and m["gfxclk_mhz"]["mean"] == 2300 and m["socket_mw"]["mean"] == 67000, m
    assert m["throttle"] == {"spl": 231, "fppt": 3299}, m["throttle"]
    gm.find_card = lambda: sys.exit("no /sys/class/drm/card*/device/gpu_metrics")
    assert TL.Sampler("gm.py").start().stop() == {"error": "no /sys/class/drm/card*/device/gpu_metrics"}
    print("OK")


main()
