#!/usr/bin/env bash
# up.sh <run-id> [cli|model|serve] [model-script.json]
#   cli    a private run folder, encryption key, empty operator file, and a `spindle` command for run.sh. No processes.
#   model  cli, plus the scripted OpenAI-compatible endpoint (default script: step-loop two-tools.json).
#   serve  model, plus an owner API key and `spindle serve` of the step-loop fixture on a free port. The default mode.
# Prints `ready …` only once the run is usable (for serve: an authenticated GET /agents answered 200). On failure it
# stops what it started and keeps the logs in evidence/.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

id=${1:-}
mode=${2:-serve}
script=${3:-$FIXTURE/scripts/two-tools.json}
run=$(run_dir "$id")
[[ $mode =~ ^(cli|model|serve)$ ]] || die "mode must be cli, model, or serve"
[[ -x $CLI ]] || die "no build at $CLI; run pnpm install && pnpm build from $REPO"
stale=$(find "$REPO/packages/runtime/src" -name '*.ts' -newer "$CLI" -print -quit)
[[ -z $stale ]] || die "dist is older than $stale; run pnpm build"
[[ $mode == cli || -f $script ]] || die "no model script at $script"
[[ ! -e $run ]] || die "$run already exists (evidence outlives down.sh); choose a new run id"

mkdir -p "$run/state/xdg" "$run/state/bin" "$run/evidence"
echo "$id" >"$run/.verify-spindle"
openssl rand -base64 32 >"$run/state/key"
: >"$run/state/spindle.toml"
printf '#!/bin/sh\nexec node %q "$@"\n' "$CLI" >"$run/state/bin/spindle"
chmod +x "$run/state/bin/spindle"
put "$run" mode "$mode"
put "$run" build "$(build_stamp)"

ready=0
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup_on_fail() {
  if [[ $ready -eq 0 ]]; then
    echo "verify-spindle: launch failed; logs in $run/evidence" >&2
    "$SKILL_DIR/scripts/down.sh" "$id" >&2 || true
  fi
}
trap cleanup_on_fail EXIT

# start <name> <log> <command…>: run it in the background and record its pid and start time for ownership checks.
start() {
  local name=$1 log=$2
  shift 2
  "$@" >"$log" 2>&1 &
  put "$run" "$name.pid" "$!"
  put "$run" "$name.start" "$(ps -o lstart= -p "$!")"
}

# wait_for <name> <log> <pattern>: the first line of <log> matching <pattern>, within 20 seconds, while <name> lives.
wait_for() {
  local line
  for _ in $(seq 1 100); do
    line=$(grep -m1 -E "$3" "$2" 2>/dev/null || true)
    if [[ -n $line ]]; then
      echo "$line"
      return 0
    fi
    owned "$run" "$1" || die "$1 exited; see $2"
    sleep 0.2
  done
  die "timed out waiting for /$3/ in $2"
}

if [[ $mode != cli ]]; then
  script=$(cd "$(dirname "$script")" && pwd)/$(basename "$script")
  put "$run" model-script "$script"
  log="$run/evidence/model-endpoint.log"
  # A source file: its #runtime imports must resolve to src, not dist (AGENTS.md).
  start endpoint "$log" node --conditions=spindle-source "$ENDPOINT" --script "$script" \
    --log "$run/evidence/model-requests.jsonl"
  # Assigned first so a failed wait stops the launch instead of recording an empty URL.
  model_url=$(wait_for endpoint "$log" '^listening ' | awk '{print $2}')
  put "$run" model-url "$model_url"
fi

if [[ $mode == serve ]]; then
  run_env "$run"
  spindle key add verify --db "$run/state/server.sqlite" >"$run/state/api-key"
  log="$run/evidence/serve.log"
  start serve "$log" spindle serve "$FIXTURE" --db "$run/state/server.sqlite" --host 127.0.0.1 --port 0
  url=$(wait_for serve "$log" '^spindle: listening ' | awk '{print $3}')
  put "$run" serve-url "$url"
  code=000
  for _ in $(seq 1 50); do
    code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(get "$run" api-key)" "$url/agents" || true)
    [[ $code == 200 ]] && break
    sleep 0.2
  done
  [[ $code == 200 ]] || die "GET /agents never answered 200 (last $code)"
fi

ready=1
echo "ready mode=$mode run=$run${url:+ serve=$url}"
