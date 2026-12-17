#!/usr/bin/env bash
# api.sh <run-id> <label> <METHOD> <path> [json-body]
# Calls the run's server with its API key. Saves the response body to evidence/<label>.json, appends the request, body,
# and status to evidence/http.log, prints the body, and prints `status <code>` last. Exits 0 whatever the status.
# Set NO_AUTH=1 to send no Authorization header.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -ge 4 ]] || die "usage: api.sh <run-id> <label> <METHOD> <path> [json-body]"
run=$(run_dir "$1")
label=$2 method=$3 path=$4 body=${5:-}
[[ -f $run/state/env ]] || die "no live state at $run"
# shellcheck disable=SC1091
source "$run/state/env"

args=(-s -o "$run/evidence/$label.json" -w '%{http_code}' -X "$method")
[[ ${NO_AUTH:-} == 1 ]] || args+=(-H "Authorization: Bearer $(cat "$run/state/api-key")")
[[ -z $body ]] || args+=(-H 'Content-Type: application/json' --data-binary "$body")
code=$(curl "${args[@]}" "$SERVE_URL$path")

{
  echo "### $label: $method $path"
  [[ -z $body ]] || echo "request: $body"
  echo "status: $code"
  cat "$run/evidence/$label.json"
  echo
} >>"$run/evidence/http.log"
cat "$run/evidence/$label.json"
echo
echo "status $code"
