#!/usr/bin/env bash
# mcp.sh <run-id> <label> <workspace> <tool> <arguments-json>
# Runs `spindle mcp --workspace <workspace>` in the run's environment and drives it as a client would: initialize,
# notifications/initialized, tools/list, one tools/call. Writes {direction, message} JSON lines to
# evidence/<label>.jsonl and the server's stderr to evidence/<label>.stderr. Exits 1 if any step fails, including a
# tool call whose result has isError.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -eq 5 ]] || die "usage: mcp.sh <run-id> <label> <workspace> <tool> <arguments-json>"
run=$(require_run "$1")
safe_name label "$2"
run_env "$run"
: >"$run/evidence/$2.jsonl"
exec node "$SKILL_DIR/scripts/mcp.mjs" "$CLI" "$3" "$4" "$5" "$run/evidence/$2.jsonl" "$run/evidence/$2.stderr"
