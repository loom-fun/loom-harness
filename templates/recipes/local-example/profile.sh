#!/bin/bash
# profile.sh BUILD_DIR SCENARIO OUT_DIR: the recipe's profile step. Runs one scenario under your profiler and leaves a
# per-dispatch CSV (kernel,ns) at OUT_DIR/kernels.csv; the harness fetches it and runs hotspots.sh on it.
set -euo pipefail
build=$1 scenario=$2 out=$3
mkdir -p "$out"
# Replace with your profiler; it must write one row per kernel dispatch: kernel name, duration in ns.
"$build/run_profile" --scenario "$scenario" --csv "$out/kernels.csv"
