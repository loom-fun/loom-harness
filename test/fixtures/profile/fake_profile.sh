#!/usr/bin/env bash
# A stand-in for profile_hal.py: prints a HAL statistics block and the meta line. PKG/m.json may carry a "slow"
# factor for the attention kernel; SCENARIO picks the workload. Usage: fake_profile.sh PKG SCENARIO [--depth N]
pkg=$1; sc=$2
f=$(python3 -c "import json,sys;print(json.load(open(sys.argv[1]+'/m.json')).get('attn',1.0))" "$pkg" 2>/dev/null || echo 1.0)
attn=$(python3 -c "print(round(10.0*$f,3))")
echo "IREE HAL device statistics:"
echo "  dispatch_function_total=0 ms"
if [ "$sc" = pf8k ]; then
  echo "  session=1 dispatch g_gemm_q8_0_k2304  count=48 total=3500.0 ms avg=72.9 ms"
  echo "  session=1 dispatch g_attn_flash2_far  count=48 total=900.0 ms avg=18.75 ms"
  echo '{"scenario": "pf8k", "requests": 1, "prompt_tokens": 8000, "completion_tokens": 2, "steps": 2, "wall_ms": 4600.0, "depth": null}'
else
  echo "  session=1 dispatch g_ink_moe_gu_nvfp4  count=480 total=60.0 ms avg=125.0 us"
  echo "  session=2 dispatch g_ink_moe_gu_nvfp4  count=480 total=60.0 ms avg=125.0 us"
  echo "  session=1 dispatch g_ink_attn_q4  count=480 total=${attn} ms avg=20.8 us"
  echo "  session=1 dispatch g_rms_norm  count=960 total=4.0 ms avg=4.2 us"
  echo '{"scenario": "dec", "requests": 1, "prompt_tokens": 40, "completion_tokens": 72, "steps": 48, "wall_ms": 180.0, "depth": null}'
fi
