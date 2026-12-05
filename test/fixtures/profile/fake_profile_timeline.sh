#!/usr/bin/env bash
# A stand-in for profile_hal.py --timeline: records its arguments in PKG/args.txt, then prints the rebuilt statistics
# block, the {"timeline": ...} line and the meta line. Usage: fake_profile_timeline.sh PKG SCENARIO [flags...]
pkg=$1; sc=$2
printf '%s\n' "$@" > "$pkg/args.txt"
echo "IREE HAL device statistics (rebuilt from the timeline: measured requests only)"
echo "  dispatch_function_total=1300.0 ms"
echo "  session=1 dispatch g_ink_moe_gu_nvfp4 count=1408 total=346.4 ms avg=246.0 us"
echo "  session=1 dispatch g_ink_attn_q4 count=1408 total=100.0 ms avg=71.0 us"
echo '{"timeline": {"window": "after the warm-up marker", "span_ms": 1420.0, "busy_ms": 1386.0, "busy_pct": 97.6, "idle_ms": 34.0, "dispatches": 44533, "dropped_records": 0, "small_gap_us": 5.0, "idle_small_ms": 27.0, "mean_gap_us": 0.77, "host_gap_us": 100.0, "host_gaps": {"count": 32, "total_ms": 7.0, "pairs": [{"after": "g_dsp_kv_store_swa", "before": "g_dsp_prepare", "count": 32, "total_ms": 7.0}]}, "instrumentation_ms": 98.0, "top": [{"name": "g_ink_moe_gu_nvfp4", "count": 1408, "total_ms": 346.4, "min_us": 130.0, "mean_us": 246.0, "max_us": 431.0, "distinct_grids": 2}], "trace": "/x/dec.trace.json", "metrics": {"samples": 70, "throttle": {"spl": 231, "fppt": 3299, "sppt": 1413}, "gfxclk_mhz": {"mean": 2300, "min": 2100, "max": 2600}, "gfx_maxfreq_mhz": {"mean": 2500, "min": 2180, "max": 2900}, "socket_mw": {"mean": 67000, "min": 64000, "max": 70000}}}}'
echo '{"scenario": "dec", "requests": 1, "prompt_tokens": 40, "completion_tokens": 64, "steps": 32, "wall_ms": 1500.0, "depth": null}'
