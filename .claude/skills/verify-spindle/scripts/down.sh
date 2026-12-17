#!/usr/bin/env bash
# down.sh <run-id>
# Stops the processes this run recorded, only while they still have this run's folder in their arguments and their
# recorded start time, then deletes state/ (databases, keys, record). evidence/ stays. The id is spent afterward.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

run=$(run_dir "${1:-}")
[[ -f $run/.verify-spindle ]] || die "$run is not a verify-spindle run"

for name in serve endpoint; do
  has "$run" "$name.pid" || continue
  pid=$(get "$run" "$name.pid")
  if owned "$run" "$name"; then
    kill "$pid"
    for _ in $(seq 1 50); do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.1
    done
    kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
    echo "stopped $name pid $pid"
  else
    echo "skipped $name pid $pid: not running or not ours"
  fi
done

rm -rf "$run/state"
echo "evidence kept in $run/evidence"
