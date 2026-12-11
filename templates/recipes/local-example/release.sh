#!/bin/bash
# release.sh STEP BUILD_DIR COMMIT: the release recipe's steps (docs/submit.md "Release"). The harness runs them in
# order; "publish" runs only after a person approved this exact commit (loom-pi submit approve-release release COMMIT).
set -euo pipefail
step=$1 build=$2 commit=$3
case $step in
  verify) test -x "$build/run_benchmark" && "$build/run_benchmark" --smoke ;;     # the candidate starts and answers
  card) mkdir -p "$build/release" && echo "# Release $commit" > "$build/release/README.md" ;;  # card and artifacts
  publish) echo "replace with your hub upload of $build/release for $commit" ;;  # e.g. a model hub push
  *) echo "unknown step $step" >&2; exit 2 ;;
esac
