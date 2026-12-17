#!/usr/bin/env bash
# stream.sh <run-id> <label> <thread-id> [seconds=10]
# Issues a WebSocket ticket (POST /auth/websocket-ticket), opens GET /threads/<id>/stream?ticket=… with Node's global
# WebSocket, and writes one line per received frame to evidence/<label>.jsonl until <seconds> pass. Run it in the
# background, wait for "open" on stdout, then trigger the activity you want to observe.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -ge 3 ]] || die "usage: stream.sh <run-id> <label> <thread-id> [seconds]"
run=$(run_dir "$1")
label=$2 thread=$3 seconds=${4:-10}
[[ -f $run/state/env ]] || die "no live state at $run"
# shellcheck disable=SC1091
source "$run/state/env"

path="/threads/$thread/stream"
ticket=$(curl -s -X POST -H "Authorization: Bearer $(cat "$run/state/api-key")" -H 'Content-Type: application/json' \
  --data-binary "{\"pathname\":\"$path\"}" "$SERVE_URL/auth/websocket-ticket" |
  node -e 'let s="";process.stdin.on("data",(c)=>(s+=c)).on("end",()=>{const j=JSON.parse(s);if(!j.ticket){console.error(s);process.exit(1)}console.log(j.ticket)})')

out="$run/evidence/$label.jsonl"
: >"$out"
WS_URL="${SERVE_URL/http:/ws:}$path?ticket=$ticket" OUT=$out SECONDS_OPEN=$seconds node -e '
const fs = require("node:fs")
const ws = new WebSocket(process.env.WS_URL)
const log = (event) => fs.appendFileSync(process.env.OUT, JSON.stringify(event) + "\n")
ws.onopen = () => { log({ event: "open" }); console.log("open") }
ws.onmessage = (m) => log({ event: "frame", data: String(m.data) })
ws.onerror = (e) => { log({ event: "error", message: String(e.message ?? e) }); console.log("error") }
ws.onclose = (c) => { log({ event: "close", code: c.code }); console.log("close", c.code); process.exit(0) }
setTimeout(() => ws.close(1000), Number(process.env.SECONDS_OPEN) * 1000)
'
echo "frames in $out"
