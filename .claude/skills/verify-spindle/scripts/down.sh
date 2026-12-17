#!/usr/bin/env bash
# down.sh <run-id>
# Stops only the processes this run started (by recorded pid, confirmed by the run path in their arguments), then
# deletes state/ (database, encryption key, API key). evidence/ stays.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

id=${1:-}
run=$(run_dir "$id")
[[ -d $run ]] || die "no run at $run"

for name in serve endpoint; do
  file="$run/state/$name.pid"
  [[ -f $file ]] || continue
  pid=$(cat "$file")
  if grep -qF "$run" <<<"$(ps -o command= -p "$pid" 2>/dev/null)"; then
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
