#!/bin/bash
# microbench.sh CHAMPION_DIR VARIANTS_JSON PAIRS: the shootout recipe's command. VARIANTS_JSON is the harness's
# {variants}: [{"name","commit","dir","env","envWords"}, ...]. For each variant, PAIRS pairs against the champion in ABBA
# order, one line per pair: LOOM_PAIR {"variant":NAME,"order":"AB","champion":{...},"candidate":{...}}.
# The whole run holds the machine's lock once, so every variant is measured under the same conditions.
set -euo pipefail
champ=$1 variants=$2 pairs=$3
# One timing of one build with some env knobs: a JSON object of numeric metrics. Replace with your microbenchmark.
measure() { env $2 "$1/kernel_bench" --json | jq -c '{us: .p50_us}'; }
n=$(jq length <<<"$variants")
for ((v = 0; v < n; v++)); do
  name=$(jq -r ".[$v].name" <<<"$variants") dir=$(jq -r ".[$v].dir" <<<"$variants") knobs=$(jq -r ".[$v].envWords" <<<"$variants")
  for ((i = 0; i < pairs; i++)); do
    if ((i % 2 == 0)); then order=AB; a=$(measure "$champ" ""); b=$(measure "$dir" "$knobs"); else order=BA; b=$(measure "$dir" "$knobs"); a=$(measure "$champ" ""); fi
    echo "LOOM_PAIR {\"variant\":\"$name\",\"order\":\"$order\",\"champion\":$a,\"candidate\":$b}"
  done
done
