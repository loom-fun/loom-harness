#!/bin/bash
# gate.sh CANDIDATE_DIR: the candidate's output on fixed prompts must match the stored reference exactly.
set -uo pipefail
out=$(mktemp)
"$1/run_benchmark" --prompts "$(dirname "$0")/prompts.txt" --greedy --output "$out" || exit 1
if cmp -s "$out" "$(dirname "$0")/reference.txt"; then
  echo 'LOOM_GATE {"name":"exact","pass":true,"detail":"identical to the reference"}'
else
  echo "LOOM_GATE {\"name\":\"exact\",\"pass\":false,\"detail\":\"$(cmp "$out" "$(dirname "$0")/reference.txt" | head -1 | tr -d '"')\"}"
fi
