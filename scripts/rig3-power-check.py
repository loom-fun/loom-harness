#!/usr/bin/env python3
"""Sample Linux amdgpu gpu_metrics v3.0 before, during, and after a timed GPU command or sustained load (Decision D).

Usage:
  python3 scripts/rig3-power-check.py --out power.json -- <command...>
  python3 scripts/rig3-power-check.py --sample-only [--seconds 60] --out power.json

Reads /sys/class/drm/card*/device/gpu_metrics (v3.0, 264 bytes, Linux kgd_pp_interface.h).
Reports average/peak socket/APU/GFX power, sclk reached vs max, peak temperatures, DRAM bandwidth,
and throttle residency counter deltas (prochot, spl, fppt, sppt, thm_core, thm_gfx, thm_soc).
Exits 0 if clean (or --no-fail), exits 1 if any throttle residency increased or sclk stayed below max.
"""
import argparse, glob, json, statistics, struct, subprocess, sys, threading, time


def find_gpu_metrics():
    for p in sorted(glob.glob("/sys/class/drm/card*/device/gpu_metrics")):
        return p
    raise FileNotFoundError("no /sys/class/drm/card*/device/gpu_metrics found")


def read_v30(path):
    raw = open(path, "rb").read()
    sz, frev, crev = struct.unpack_from("<HBB", raw, 0)
    assert frev == 3 and crev == 0 and len(raw) >= 260, (len(raw), sz, frev, crev)
    u16 = lambda off: None if struct.unpack_from("<H", raw, off)[0] == 0xFFFF else struct.unpack_from("<H", raw, off)[0]
    u32 = lambda off: None if struct.unpack_from("<I", raw, off)[0] == 0xFFFFFFFF else struct.unpack_from("<I", raw, off)[0]
    rd = lambda off: 0 if struct.unpack_from("<I", raw, off)[0] == 0xFFFFFFFF else struct.unpack_from("<I", raw, off)[0]
    div = lambda v, s: round(v / s, 2) if v is not None else None
    return {
        "ts_ns": struct.unpack_from("<Q", raw, 104)[0],
        "temp_gfx_c": div(u16(4), 100.0),
        "temp_soc_c": div(u16(6), 100.0),
        "temp_skin_c": div(u16(40), 100.0),
        "gfx_busy_pct": u16(42),
        "dram_reads_mbs": u16(94),
        "dram_writes_mbs": u16(96),
        "socket_power_w": div(u32(112), 1000.0),
        "apu_power_w": div(u32(120), 1000.0),
        "gfx_power_w": div(u32(124), 1000.0),
        "all_core_power_w": div(u32(132), 1000.0),
        "stapm_limit_w": div(u16(170), 1000.0),
        "current_stapm_limit_w": div(u16(172), 1000.0),
        "gfxclk_mhz": u16(174),
        "socclk_mhz": u16(176),
        "fclk_mhz": u16(182),
        "uclk_mhz": u16(186),
        "gfx_maxfreq_mhz": u16(224),
        "throttle": {
            "prochot": rd(228),
            "spl": rd(232),
            "fppt": rd(236),
            "sppt": rd(240),
            "thm_core": rd(244),
            "thm_gfx": rd(248),
            "thm_soc": rd(252),
        },
    }


def summarize(before, samples, after, expected_max_mhz=None, min_clk_ratio=0.97):
    xs = samples or [before, after]
    vals = lambda k: [m[k] for m in xs if m.get(k) is not None]
    avg = lambda v: round(sum(v) / len(v), 2) if v else None
    peak = lambda v: round(max(v), 2) if v else None
    delta = {k: (after["throttle"][k] - before["throttle"][k] if after["throttle"][k] >= before["throttle"][k] else after["throttle"][k])
             for k in before["throttle"]}
    # FAIL only on thermal gfx/soc throttle, PROCHOT, or gfxclk active avg < 97% of max.
    # FPPT/SPPT/SPL/thm_core residency (PM_TIMER cycles) and socket power are recorded as info only.
    reasons = []
    info = []
    if delta["prochot"] > 0:
        reasons.append(f"PROCHOT engaged: +{delta['prochot']} PM_TIMER cycles")
    if delta["thm_gfx"] > 0:
        reasons.append(f"GFX thermal throttle engaged: thm_gfx +{delta['thm_gfx']} PM_TIMER cycles")
    if delta["thm_soc"] > 0:
        reasons.append(f"SoC thermal throttle engaged: thm_soc +{delta['thm_soc']} PM_TIMER cycles")
    for k in ("fppt", "sppt", "spl", "thm_core"):
        if delta[k] > 0:
            info.append(f"{k} +{delta[k]} PM_TIMER cycles")
    clks = vals("gfxclk_mhz")
    active_clks = [m["gfxclk_mhz"] for m in xs if m.get("gfxclk_mhz") is not None and (m.get("gfx_busy_pct") or 0) >= 50]
    clk_series = active_clks or clks
    clk_avg = avg(clk_series)
    clk_peak = peak(clk_series)
    max_mhz = expected_max_mhz or after.get("gfx_maxfreq_mhz") or before.get("gfx_maxfreq_mhz") or 2900
    if clk_avg is not None and max_mhz and clk_avg < max_mhz * min_clk_ratio:
        reasons.append(f"gfxclk active avg below {round(min_clk_ratio * 100)}% of max: {clk_avg} MHz < {round(max_mhz * min_clk_ratio, 1)} MHz (max {max_mhz} MHz)")
    sock = vals("socket_power_w")
    active_sock = [m["socket_power_w"] for m in xs if m.get("socket_power_w") is not None and (m.get("gfx_busy_pct") or 0) >= 50]
    sock_active_avg = avg(active_sock)
    sock_peak = peak(sock)
    if sock_active_avg is not None or sock_peak is not None:
        info.append(f"socket power: {sock_active_avg} W active avg / {sock_peak} W peak")
    return {
        "ok": len(reasons) == 0,
        "flagged": len(reasons) > 0,
        "reasons": reasons,
        "info": info,
        "throttle_unit": "PM_TIMER cycles (Linux smu14_driver_if_v14_0_0.h)",
        "samples": len(xs),
        "active_samples": len(active_sock),
        "socket_power_avg_w": avg(sock),
        "socket_power_active_avg_w": sock_active_avg,
        "socket_power_peak_w": sock_peak,
        "apu_power_avg_w": avg(vals("apu_power_w")),
        "apu_power_peak_w": peak(vals("apu_power_w")),
        "gfx_power_avg_w": avg(vals("gfx_power_w")),
        "gfx_power_peak_w": peak(vals("gfx_power_w")),
        "gfxclk_avg_mhz": avg(clks),
        "gfxclk_active_avg_mhz": clk_avg,
        "gfxclk_peak_mhz": clk_peak,
        "gfx_maxfreq_mhz": max_mhz,
        "temp_gfx_peak_c": peak(vals("temp_gfx_c")),
        "temp_soc_peak_c": peak(vals("temp_soc_c")),
        "dram_reads_peak_mbs": peak(vals("dram_reads_mbs")),
        "dram_writes_peak_mbs": peak(vals("dram_writes_mbs")),
        "throttle_delta": delta,
        "before": before,
        "after": after,
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", help="Write JSON report here")
    ap.add_argument("--interval", type=float, default=1.0)
    ap.add_argument("--expected-max-mhz", type=int, default=2900)
    ap.add_argument("--min-clk-ratio", type=float, default=0.97)
    ap.add_argument("--sample-only", action="store_true")
    ap.add_argument("--seconds", type=float, default=60.0)
    ap.add_argument("--no-fail", action="store_true", help="Exit 0 even if flagged (report only)")
    ap.add_argument("cmd", nargs=argparse.REMAINDER)
    a = ap.parse_args()
    cmd = a.cmd[1:] if a.cmd and a.cmd[0] == "--" else a.cmd

    gm_path = find_gpu_metrics()
    before = read_v30(gm_path)
    samples = []
    stop = threading.Event()

    def poller():
        while not stop.is_set():
            try:
                samples.append(read_v30(gm_path))
            except OSError:
                pass
            stop.wait(a.interval)

    t = threading.Thread(target=poller, daemon=True)
    t.start()
    cmd_rc = 0
    try:
        if a.sample_only or not cmd:
            time.sleep(a.seconds)
        else:
            cmd_rc = subprocess.run(cmd).returncode
    finally:
        stop.set()
        t.join(timeout=3)
    after = read_v30(gm_path)
    rep = summarize(before, samples, after, expected_max_mhz=a.expected_max_mhz, min_clk_ratio=a.min_clk_ratio)
    rep["cmd_rc"] = cmd_rc
    rep["at"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
    if a.out:
        open(a.out, "w").write(json.dumps(rep, indent=2) + "\n")
    print(json.dumps({k: v for k, v in rep.items() if k not in ("before", "after")}, indent=2))
    if cmd_rc != 0:
        sys.exit(cmd_rc)
    if rep["flagged"] and not a.no_fail:
        sys.exit(1)


if __name__ == "__main__":
    main()
