"""The HAL timeline of a profile run, summarised for the harness (loom_profile's timeline mode, redesign F7).

profile_hal.py --timeline writes loom-serve's raw profile bundle (.irpf) instead of printing statistics (the two cannot
be combined). The workspace's reader (irpf_trace.py: parse, analyse, chrome, fname) decodes it; this module:
  - picks the measured window: everything after the marker pause profile_hal.py makes after its warm-up (the largest
    idle gap of at least MARK_MIN_S), so weight preparation and first-use work are not in the numbers;
  - rebuilds the per-function statistics block the harness already parses, for that window;
  - adds what statistics cannot show: GPU busy and idle over the window, small (launch) gaps, host gaps of at least
    HOST_GAP_US with the kernels on either side, per-call spread and grids of the top kernels, the instrumentation
    estimate, a Perfetto trace, and the clocks, power and throttling sampled while the requests ran (gpu_metrics.py).
"""
import importlib.util
import threading

MARK_S = 2.5
MARK_MIN_S = 2.0
HOST_GAP_US = 100.0
SMALL_GAP_US = 5.0


def load(path, name):
    spec = importlib.util.spec_from_file_location(name, path)
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    return m


def _dispatches(p):
    return sorted((d for d in p["dispatches"] if d["end"] > d["start"]), key=lambda d: d["start"])


def marker_window(p):
    """(start_ms, inf) relative to the first dispatch, after the largest idle gap of at least MARK_MIN_S; else None."""
    ns = 1e9 / p["tick_hz"]
    ds = _dispatches(p)
    if not ds:
        return None
    t0, end, best = ds[0]["start"], ds[0]["end"], None
    for d in ds[1:]:
        if d["start"] > end:
            g = (d["start"] - end) * ns
            if g >= MARK_MIN_S * 1e9 and (best is None or g > best[0]):
                best = (g, (d["start"] - t0) * ns / 1e6)
        end = max(end, d["end"])
    return None if best is None else (best[1] - 1e-6, float("inf"))


def host_gaps(reader, p, window, min_us=HOST_GAP_US, top=3):
    """Idle gaps of at least min_us in the window, grouped by the kernels on either side (as analyse pairs them)."""
    ns = 1e9 / p["tick_hz"]
    ds = _dispatches(p)
    if not ds:
        return {"count": 0, "total_ms": 0.0, "pairs": []}
    t0 = ds[0]["start"]
    if window:
        ds = [d for d in ds if window[0] <= (d["start"] - t0) * ns / 1e6 < window[1]]
    by, n, total = {}, 0, 0.0
    end = ds[0]["end"] if ds else 0
    for prev, d in zip(ds, ds[1:]):
        if d["start"] > end:
            g = (d["start"] - end) * ns
            if g >= min_us * 1e3:
                k = (reader.fname(p, prev), reader.fname(p, d))
                c = by.setdefault(k, [0, 0.0])
                c[0] += 1
                c[1] += g / 1e6
                n += 1
                total += g / 1e6
        end = max(end, d["end"])
    pairs = sorted(by.items(), key=lambda kv: -kv[1][1])[:top]
    return {"count": n, "total_ms": total, "pairs": [{"after": a, "before": b, "count": c, "total_ms": t} for (a, b), (c, t) in pairs]}


def stats_block(s):
    lines = ["IREE HAL device statistics (rebuilt from the timeline: measured requests only)",
             f"  dispatch_function_total={s['sum_kernel_ms']:.3f} ms"]
    if s.get("dropped_records"):
        lines.append(f"  dropped_records={s['dropped_records']}")
    for f in s["functions"]:
        lines.append(f"  session=1 dispatch {f['name']} count={f['count']} total={f['total_ms']:.6f} ms avg={f['mean_us']:.3f} us")
    return "\n".join(lines)


def summarise(reader, path, metrics=None, trace=None, top=6):
    """(statistics block, timeline dict) for the bundle at path, or (None, reason)."""
    p = reader.parse(path)
    win = marker_window(p)
    s = reader.analyse(p, win, 10**6, SMALL_GAP_US)
    if not s.get("dispatches"):
        return None, "no dispatch events in the timeline"
    if trace:
        reader.chrome(p, trace, win)
    tl = {
        "window": "after the warm-up marker" if win else "whole capture (no marker gap found: includes warm-up)",
        "window_start_ms": round(win[0], 3) if win else 0.0,
        "span_ms": s["span_ms"], "busy_ms": s["gpu_busy_ms"], "busy_pct": s["gpu_busy_pct"], "idle_ms": s["idle_ms"],
        "dispatches": s["dispatches"], "dropped_records": s.get("dropped_records", 0),
        "small_gap_us": SMALL_GAP_US, "idle_small_ms": s["idle_ms"] - s["idle_in_gaps_ge_threshold_ms"],
        "mean_gap_us": s["mean_gap_us"], "gap_histogram": s["gap_histogram"],
        "host_gap_us": HOST_GAP_US, "host_gaps": host_gaps(reader, p, win),
        "instrumentation_ms": s.get("est_instrumentation_ms"),
        "top": [{k: f[k] for k in ("name", "count", "total_ms", "min_us", "mean_us", "max_us", "distinct_grids")} for f in s["functions"][:top]],
        "trace": trace,
    }
    if metrics is not None:
        tl["metrics"] = metrics
    return stats_block(s), tl


class Sampler:
    """gpu_metrics while the measured requests run: clocks, the enforced clock limit, power and throttle reasons."""

    def __init__(self, module_path, interval_s=0.02):
        self.m = load(module_path, "loom_gpu_metrics")
        self.interval_s = interval_s
        self.samples, self.error = [], None
        self.stop_ev = threading.Event()
        try:
            self.card = self.m.find_card()
        except SystemExit as e:
            self.card, self.error = None, str(e)
        self.t = threading.Thread(target=self._run, daemon=True)

    def _run(self):
        while not self.stop_ev.is_set():
            try:
                s = self.m.read(self.card)
                if not self.samples or s["system_clock_counter_ns"] != self.samples[-1]["system_clock_counter_ns"]:
                    self.samples.append(s)
            except Exception as e:  # noqa: BLE001 - telemetry is optional; say why it is missing
                self.error = str(e)
                return
            self.stop_ev.wait(self.interval_s)

    def start(self):
        if self.card:
            self.t.start()
        return self

    def stop(self):
        if self.card:
            self.stop_ev.set()
            self.t.join(5)
        if not self.samples:
            return {"error": self.error or "no gpu_metrics samples"}
        s = self.m.summarise(self.samples, busy_only=True)
        if not s.get("used"):
            s = self.m.summarise(self.samples)
        out = {"samples": s.get("used", 0), "throttle": {k: v for k, v in (s.get("throttle_residency_delta") or {}).items() if v > 0}}
        for k, name in (("average_gfxclk_frequency", "gfxclk_mhz"), ("current_gfx_maxfreq", "gfx_maxfreq_mhz"), ("average_fclk_frequency", "fclk_mhz"),
                        ("average_socket_power", "socket_mw"), ("temperature_gfx", "temp_gfx_c")):
            if k in s:
                out[name] = s[k]
        return out
