#!/usr/bin/env bash
# Global laptop heavy-command semaphore (flock-based, 2 slots, 30 GiB MemAvailable floor).
# Prevents OOM-killer events when multiple agents run loom-compile / loom-check / build.py / loom-serve at once.
#
# Usage:
#   scripts/heavy-sem.sh [--slots N] [--min-free-gib G] [--timeout-sec S] -- <cmd...>
# Env overrides:
#   LOOM_HEAVY_SEM_DIR      lock dir (default: /tmp/loom-heavy-sem)
#   LOOM_HEAVY_SLOTS        max concurrent heavy commands (default: 2)
#   LOOM_HEAVY_MIN_FREE_GIB MemAvailable floor in GiB before acquiring/running (default: 30)
#   LOOM_HEAVY_TIMEOUT_SEC  optional max wait seconds (0 = wait forever; default: 0)
set -euo pipefail

SEM_DIR="${LOOM_HEAVY_SEM_DIR:-/tmp/loom-heavy-sem}"
SLOTS="${LOOM_HEAVY_SLOTS:-2}"
MIN_FREE_GIB="${LOOM_HEAVY_MIN_FREE_GIB:-30}"
TIMEOUT_SEC="${LOOM_HEAVY_TIMEOUT_SEC:-0}"

while [ $# -gt 0 ]; do
  case "$1" in
    --slots) SLOTS="$2"; shift 2 ;;
    --min-free-gib) MIN_FREE_GIB="$2"; shift 2 ;;
    --timeout-sec) TIMEOUT_SEC="$2"; shift 2 ;;
    --) shift; break ;;
    *) break ;;
  esac
done

if [ $# -eq 0 ]; then
  echo "heavy-sem.sh: missing command" >&2
  exit 2
fi

# Allow nested heavy commands inside the same process tree (e.g. build.py -> loom-check) without self-deadlock
if [ "${LOOM_HEAVY_SEM_HELD:-0}" = "1" ]; then
  exec "$@"
fi

mkdir -p "$SEM_DIR"
chmod 1777 "$SEM_DIR" 2>/dev/null || true

mem_avail_gib() {
  awk '/^MemAvailable:/ { printf "%d\n", int($2 / 1048576) }' /proc/meminfo 2>/dev/null || echo 999
}

START_TS=$(date +%s)
ACQUIRED_SLOT=-1
LOCK_FD=200

while true; do
  NOW_TS=$(date +%s)
  if [ "$TIMEOUT_SEC" -gt 0 ] && [ $((NOW_TS - START_TS)) -ge "$TIMEOUT_SEC" ]; then
    echo "heavy-sem.sh: TIMEOUT after ${TIMEOUT_SEC}s waiting for slot (slots=$SLOTS, min_free=${MIN_FREE_GIB}GiB, avail=$(mem_avail_gib)GiB)" >&2
    exit 124
  fi

  AVAIL=$(mem_avail_gib)
  if [ "$AVAIL" -lt "$MIN_FREE_GIB" ]; then
    sleep 2
    continue
  fi

  for ((i=0; i<SLOTS; i++)); do
    LOCK_FILE="$SEM_DIR/slot-${i}.lock"
    eval "exec ${LOCK_FD}>\"$LOCK_FILE\""
    if flock -n "$LOCK_FD"; then
      # Re-check MemAvailable after acquiring slot
      AVAIL2=$(mem_avail_gib)
      if [ "$AVAIL2" -lt "$MIN_FREE_GIB" ]; then
        flock -u "$LOCK_FD"
        eval "exec ${LOCK_FD}>&-"
        break
      fi
      printf '{"pid":%d,"slot":%d,"ts":"%s","cmd":"%s"}\n' "$$" "$i" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$1" > "$SEM_DIR/slot-${i}.holder" 2>/dev/null || true
      ACQUIRED_SLOT="$i"
      break
    fi
    eval "exec ${LOCK_FD}>&-"
  done

  if [ "$ACQUIRED_SLOT" -ge 0 ]; then
    break
  fi
  sleep 1
done

export LOOM_HEAVY_SEM_HELD=1
set +e
"$@"
RC=$?
set -e
rm -f "$SEM_DIR/slot-${ACQUIRED_SLOT}.holder" 2>/dev/null || true
flock -u "$LOCK_FD" 2>/dev/null || true
eval "exec ${LOCK_FD}>&-" 2>/dev/null || true
exit "$RC"
