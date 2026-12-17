#!/usr/bin/env bash
# doctor.sh [run-id]
# Read-only. Without a run id, checks the build the CLI journeys use. With one, also checks that run's server: both
# processes are ours and alive, the port belongs to our serve pid, and the API key authenticates.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

ok() { echo "ok   $*"; }
fail() {
  echo "FAIL $*"
  exit 1
}

[[ -x $CLI ]] || fail "no build at $CLI (pnpm install && pnpm build)"
stale=$(find "$REPO/packages/runtime/src" -name '*.ts' -newer "$CLI" -print -quit)
[[ -z $stale ]] || fail "dist older than $stale (pnpm build)"
ok "build $(node "$CLI" --version) at $CLI, newer than every src file"
[[ $(git -C "$REPO" rev-parse --show-toplevel) == "$REPO" ]] || fail "helpers resolved repo $REPO, not a git root"
ok "checkout $REPO at $(git -C "$REPO" rev-parse --short HEAD)"

[[ -n ${1:-} ]] || exit 0
run=$(run_dir "$1")
[[ -f $run/state/env ]] || fail "no live state at $run (never launched, or already torn down)"
# shellcheck disable=SC1091
source "$run/state/env"

for name in serve endpoint; do
  pid=$(cat "$run/state/$name.pid")
  grep -qF "$run" <<<"$(ps -o command= -p "$pid" 2>/dev/null)" || fail "$name pid $pid is not running with this run's paths"
  ok "$name pid $pid alive"
done

port=${SERVE_URL##*:}
lsof -nP -a -p "$(cat "$run/state/serve.pid")" -iTCP:"$port" -sTCP:LISTEN >/dev/null || fail "port $port is not held by our serve pid"
ok "port $port held by our serve pid"

code=$(curl -s -o /dev/null -w '%{http_code}' "$SERVE_URL/agents")
[[ $code == 401 ]] || fail "unauthenticated GET /agents answered $code, expected 401"
code=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(cat "$run/state/api-key")" "$SERVE_URL/agents")
[[ $code == 200 ]] || fail "authenticated GET /agents answered $code, expected 200"
ok "API key authenticates at $SERVE_URL (model endpoint $MODEL_URL, script $MODEL_SCRIPT)"
