#!/bin/bash
# bench.sh CHAMPION_DIR CANDIDATE_DIR PAIRS OFFSET: one LOOM_PAIR line per pair, AB when the pair's index is even, BA
# when odd, so the alternation continues across the harness's looks.
set -euo pipefail
champ=$1 cand=$2 pairs=$3 offset=$4
# One run of one build: a JSON object of numeric metrics. Replace with your benchmark.
measure() { "$1/run_benchmark" --json | jq -c '{tok_s: .tokens_per_s, ttft_ms: .ttft_ms}'; }
for ((i = offset; i < offset + pairs; i++)); do
  if ((i % 2 == 0)); then order=AB; a=$(measure "$champ"); b=$(measure "$cand"); else order=BA; b=$(measure "$cand"); a=$(measure "$champ"); fi
  echo "LOOM_PAIR {\"order\":\"$order\",\"champion\":$a,\"candidate\":$b}"
done
