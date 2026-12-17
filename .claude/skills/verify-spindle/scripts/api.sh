#!/usr/bin/env bash
# api.sh <run-id> <label> <METHOD> <path> [json-body]
# Calls the run's server with its API key. Saves the response body to evidence/<label>.json, appends the request, body,
# and status to evidence/http.log, prints the body, and prints `status <code>` last. Exits 0 for any HTTP status and
# 1 when no response arrives within 30 s. Set NO_AUTH=1 to send no Authorization header.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -ge 4 ]] || die "usage: api.sh <run-id> <label> <METHOD> <path> [json-body]"
run=$(require_run "$1")
safe_name label "$2"
label=$2 method=$3 path=$4 body=${5:-}
url=$(get "$run" serve-url)

args=(-s -m 30 -o "$run/evidence/$label.json" -w '%{http_code}' -X "$method")
[[ ${NO_AUTH:-} == 1 ]] || args+=(-H "Authorization: Bearer $(get "$run" api-key)")
[[ -z $body ]] || args+=(-H 'Content-Type: application/json' --data-binary "$body")
code=$(curl "${args[@]}" "$url$path") || die "$method $path got no response (curl exit $?)"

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
