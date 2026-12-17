#!/usr/bin/env bash
# mcp.sh <run-id> <label> <workspace> <tool> <arguments-json>
# Starts `spindle mcp --workspace <workspace>` with the run's operator file and scripted model, then sends initialize,
# notifications/initialized, tools/list, and one tools/call, each only after the previous response arrives (the server
# refuses tools/list sent before it has processed initialized). Writes the transcript to evidence/<label>.jsonl
# (">" lines sent, "<" lines received) and prints it. Closing stdin stops the server.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -eq 5 ]] || die "usage: mcp.sh <run-id> <label> <workspace> <tool> <arguments-json>"
run=$(require_run "$1")
label=$2 workspace=$3 tool=$4 arguments=$5
run_env "$run"

transcript="$run/evidence/$label.jsonl"
out="$run/state/$label.out"
fifo="$run/state/$label.fifo"
: >"$out"
: >"$transcript"
rm -f "$fifo"
mkfifo "$fifo"
# cat turns the FIFO into a pipe: on macOS node never sees end of input on a FIFO stdin, so the server would not exit.
cat "$fifo" | node "$CLI" mcp --workspace "$workspace" >"$out" 2>"$run/evidence/$label.stderr" &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
exec 3>"$fifo"

send() {
  printf '%s\n' "$1" >&3
  echo "> $1" >>"$transcript"
}
# await <id> <seconds>: block until the response with that JSON-RPC id is on stdout.
await() {
  for _ in $(seq 1 $(($2 * 5))); do
    line=$(grep -m1 -F "\"id\":$1}" "$out" || grep -m1 -F "\"id\":$1," "$out" || true)
    if [[ -n $line ]]; then
      echo "< $line" >>"$transcript"
      return 0
    fi
    kill -0 "$pid" 2>/dev/null || die "mcp server exited; see $run/evidence/$label.stderr"
    sleep 0.2
  done
  die "no response with id $1 within $2 s"
}

send '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"verify-spindle","version":"0"}}}'
await 1 60
send '{"jsonrpc":"2.0","method":"notifications/initialized"}'
sleep 0.5
send '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
await 2 120
send "{\"jsonrpc\":\"2.0\",\"id\":3,\"method\":\"tools/call\",\"params\":{\"name\":\"$tool\",\"arguments\":$arguments}}"
await 3 300
exec 3>&-
wait "$pid" || echo "mcp exited $?" >>"$transcript"
rm -f "$fifo" "$out"
cat "$transcript"
