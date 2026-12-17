#!/usr/bin/env bash
# stream.sh <run-id> <label> <thread-id> [seconds=10]
# Issues a WebSocket ticket (POST /auth/websocket-ticket), opens /threads/<id>/stream?ticket=… with Node's global
# WebSocket, and appends one JSON object per event ({event: open|frame|error|close}) to evidence/<label>.jsonl until
# <seconds> pass. Prints `open` once connected. Run it in the background, wait for `open`, then trigger activity.
# Exits 1 when the ticket is refused, the socket never opens, or it closes with a code other than 1000.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -ge 3 ]] || die "usage: stream.sh <run-id> <label> <thread-id> [seconds]"
run=$(require_run "$1")
safe_name label "$2"
out="$run/evidence/$2.jsonl"
: >"$out"
# shellcheck disable=SC2016 # the program is JavaScript, read from env
SERVE_URL=$(get "$run" serve-url) API_KEY=$(get "$run" api-key) THREAD=$3 SECONDS_OPEN=${4:-10} OUT=$out node -e '
const fs = require("node:fs")
const { SERVE_URL, API_KEY, THREAD, SECONDS_OPEN, OUT } = process.env
const log = (event) => fs.appendFileSync(OUT, `${JSON.stringify(event)}\n`)
const path = `/threads/${encodeURIComponent(THREAD)}/stream`
const main = async () => {
  const response = await fetch(`${SERVE_URL}/auth/websocket-ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({ pathname: path }),
    signal: AbortSignal.timeout(10_000),
  })
  const body = await response.json()
  if (!response.ok || !body.ticket) {
    log({ event: "error", message: `ticket refused: ${response.status} ${JSON.stringify(body)}` })
    console.error(`ticket refused: ${response.status}`)
    process.exit(1)
  }
  let opened = false
  const ws = new WebSocket(`${SERVE_URL.replace(/^http/, "ws")}${path}?ticket=${encodeURIComponent(body.ticket)}`)
  ws.onopen = () => { opened = true; log({ event: "open" }); console.log("open") }
  ws.onmessage = (m) => log({ event: "frame", data: JSON.parse(String(m.data)) })
  ws.onerror = (e) => log({ event: "error", message: String(e.message || e.type) })
  ws.onclose = (c) => {
    log({ event: "close", code: c.code })
    console.log(`close ${c.code}`)
    process.exit(opened && c.code === 1000 ? 0 : 1)
  }
  setTimeout(() => ws.close(1000), Number(SECONDS_OPEN) * 1000)
}
main().catch((error) => { log({ event: "error", message: String(error) }); console.error(String(error)); process.exit(1) })
'
