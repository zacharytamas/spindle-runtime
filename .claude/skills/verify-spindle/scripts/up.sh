#!/usr/bin/env bash
# up.sh <run-id> [model-script.json] [project-dir]
# Starts a scripted OpenAI-compatible model endpoint and `spindle serve` against a fresh database, mints an owner API key,
# and prints `ready <url>` once an authenticated GET /agents answers 200. Defaults: the step-loop fixture and its
# two-tools.json script. Each model request consumes the next scripted response; see the script's "repeat" flag.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

id=${1:-}
run=$(run_dir "$id")
script=${2:-$FIXTURE/scripts/two-tools.json}
project=${3:-$FIXTURE}

[[ -x $CLI ]] || die "no build at $CLI; run pnpm install && pnpm build from $REPO"
stale=$(find "$REPO/packages/runtime/src" -name '*.ts' -newer "$CLI" -print -quit)
[[ -z $stale ]] || die "dist is older than $stale; run pnpm build"
[[ -f $script ]] || die "no model script at $script"
[[ -d $project/agents ]] || die "no agents/ in $project"
script=$(cd "$(dirname "$script")" && pwd)/$(basename "$script")
project=$(cd "$project" && pwd)
[[ ! -e $run ]] || die "$run already exists; pick a new run id or run down.sh $id"

mkdir -p "$run/state/xdg" "$run/evidence"
isolate "$run"
(umask 077 && openssl rand -base64 32 >"$SPINDLE_ENCRYPTION_KEY_FILE")
: >"$SPINDLE_CONFIG"

ready=0
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup_on_fail() {
  if [[ $ready -eq 0 ]]; then
    echo "verify-spindle: launch failed; logs in $run/evidence" >&2
    "$SKILL_DIR/scripts/down.sh" "$id" >&2 || true
  fi
}
trap cleanup_on_fail EXIT

# wait_for <file> <pattern> <pid>: the first line of <file> matching <pattern>, within 20 seconds, while <pid> lives.
wait_for() {
  local line
  for _ in $(seq 1 100); do
    line=$(grep -m1 -E "$2" "$1" 2>/dev/null || true)
    if [[ -n $line ]]; then
      echo "$line"
      return 0
    fi
    kill -0 "$3" 2>/dev/null || die "process $3 exited; see $1"
    sleep 0.2
  done
  die "timed out waiting for /$2/ in $1"
}

node "$ENDPOINT" --script "$script" --log "$run/evidence/model-requests.jsonl" >"$run/evidence/model-endpoint.log" 2>&1 &
echo $! >"$run/state/endpoint.pid"
model_url=$(wait_for "$run/evidence/model-endpoint.log" '^listening ' "$(cat "$run/state/endpoint.pid")" | awk '{print $2}')

(umask 077 && node "$CLI" key add verify --db "$run/state/server.sqlite" >"$run/state/api-key")

SPINDLE_TEST_BASE_URL=$model_url SPINDLE_TEST_MODEL=scripted \
  node "$CLI" serve "$project" --db "$run/state/server.sqlite" --host 127.0.0.1 --port 0 \
  >"$run/evidence/serve.log" 2>&1 &
echo $! >"$run/state/serve.pid"
serve_url=$(wait_for "$run/evidence/serve.log" '^spindle: listening ' "$(cat "$run/state/serve.pid")" | awk '{print $3}')

cat >"$run/state/env" <<EOF
SERVE_URL=$serve_url
MODEL_URL=$model_url
PROJECT=$project
MODEL_SCRIPT=$script
EOF

for _ in $(seq 1 50); do
  code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(cat "$run/state/api-key")" "$serve_url/agents" || true)
  if [[ $code == 200 ]]; then
    ready=1
    echo "ready $serve_url run=$run"
    exit 0
  fi
  sleep 0.2
done
die "GET /agents never answered 200 (last $code)"
