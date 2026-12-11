#!/bin/bash
# hotspots.sh KERNELS_CSV: the recipe's profile parser (runs on this machine). Prints the compact table the agent reads:
# kernel, share of GPU time, calls, total ms; the top 25 by time.
set -euo pipefail
awk -F, '{ t[$1] += $2; n[$1]++; all += $2 }
  END { for (k in t) printf "%s %.1f %d %.2f\n", k, 100 * t[k] / all, n[k], t[k] / 1e6 }' "$1" |
  sort -k2,2 -nr | head -25 | awk 'BEGIN { printf "%-48s %7s %8s %10s\n", "kernel", "time %", "calls", "ms" }
  { printf "%-48s %7s %8s %10s\n", $1, $2, $3, $4 }'
