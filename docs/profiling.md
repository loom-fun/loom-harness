# Profiling

What the harness measures about where GPU time goes, and what it cannot.

## Sources (hrx-loom 0.2.0, loom-serve)

- **HAL dispatch statistics:** `loom-serve --device_profiling_mode=dispatch-events,executable-metadata
  --device_profiling_flush_interval_ms=5 --print_device_statistics` prints one row per kernel when the server
  exits: dispatch count and total device time. That is the only runtime per-kernel source. Each queue keeps a few
  thousand records between flushes; a long prefill can drop records (`dropped_records=N`), which the harness detects
  and reports instead of trusting the totals.
- **The compile report** (`loom-compile --compile-report`): per function, final VGPR/SGPR, LDS, occupancy and its
  limiter, the wait plan (full drains, partial waits), spill stores and reloads, and the static instruction mix
  (VALU, SALU, WMMA, dot, global loads and stores and their bytes, LDS operations). Static: instructions in the code,
  not executed counts.
- **Not available:** hardware counters. The `amdgpu` device is AMD's native driver, not ROCr, so rocprofv3 does
  not attach, and loom-serve's "counters" are serving work counters. There is no per-dispatch timeline either; the
  host and launch overhead is the gap between the GPU's busy time and the requests' wall time.

## What the harness does with them

- `scripts/loom/profile_hal.py PKG --scenario dec|pf2k|pf8k|long32k|long64k|c4 [--depth N] [--temperature T
  --seed S]`: one server per profile, identical prompts every run; prints the statistics and a meta line (tokens,
  verify steps, wall time).
- `loom_try` profiles the scenario its focus targets (`profile.scenarios`: decode -> dec, prefill -> pf8k), `reps`
  times per package (cached; a package never changes), and reports:
  - GPU busy vs wall time (overhead), time and dispatches per verify step;
  - kernel families (`profile.families`, the loom-benchmark `profile_families.json` format) with their share, time
    per step and change vs the champion; with `profile.familyKinds` (family -> roofline weight kinds), the bandwidth
    each family achieves on the weights it reads, as GB/s and percent of the roofline bandwidth (decode);
  - the top kernels (count, share, change) and the step's distance to the bandwidth floor;
  - side effects: kernels outside the declared ones that moved, or some faster and others slower, judged against
    three times each kernel's run-to-run spread when `reps` > 1;
  - for the declared `kernels`: the compile report against the champion's build of the same kernel (VGPR, LDS,
    occupancy, instructions, VALU, WMMA, dot, global loads and bytes, LDS ops, drains, partial waits, spills).
- `loom_profile` (agent tool): the champion or baseline in any scenario, optionally at a pinned draft depth, with the
  change since the baseline. Refused while a trial measures.
