#!/usr/bin/env bash
# doctor.sh [run-id]
# Read-only. Without a run id: the build exists, is newer than every source file, and runs. With one: the run is live,
# was launched from the current build, its processes are ours, and (serve mode) the port is our server's and the API
# key authenticates. Exits 1 at the first FAIL.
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
version=$(node "$CLI" --version 2>&1) || fail "spindle --version failed: $version"
ok "$version at $CLI, build $(build_stamp)"

[[ -n ${1:-} ]] || exit 0
run=$(run_dir "$1")
[[ -f $run/.verify-spindle && -d $run/state ]] || fail "no live run at $run (never launched, or torn down)"
mode=$(get "$run" mode)
[[ $(get "$run" build) == "$(build_stamp)" ]] ||
  fail "run was launched from build $(get "$run" build); current is $(build_stamp). Launch a new run."
ok "run $1 ($mode) launched from the current build"
[[ $mode == cli ]] && exit 0

owned "$run" endpoint || fail "scripted model endpoint is not running as this run's process"
ok "model endpoint $(get "$run" model-url) pid $(get "$run" endpoint.pid), script $(get "$run" model-script)"
[[ $mode == model ]] && exit 0

owned "$run" serve || fail "spindle serve is not running as this run's process"
url=$(get "$run" serve-url)
lsof -nP -a -p "$(get "$run" serve.pid)" -iTCP:"${url##*:}" -sTCP:LISTEN >/dev/null || fail "${url##*:} is not our server's port"
ok "serve pid $(get "$run" serve.pid) holds $url"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' "$url/agents" || true)
[[ $code == 401 ]] || fail "unauthenticated GET /agents answered $code, expected 401"
code=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $(get "$run" api-key)" "$url/agents" || true)
[[ $code == 200 ]] || fail "authenticated GET /agents answered $code, expected 200"
ok "API key authenticates"
