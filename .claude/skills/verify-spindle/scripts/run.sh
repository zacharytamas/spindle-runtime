#!/usr/bin/env bash
# run.sh <run-id> <label> <command…>
# Runs one command from the repository root in the run's isolated environment (see lib.sh run_env; `spindle` is the
# checkout's build, and $RUN, $EVIDENCE, and $FIXTURE are set for `bash -c` commands). Stdin passes through. Records
# evidence/<label>.cmd, .out, .err, and .exit, prints stdout, stderr, and `exit <code>`, and exits with the command's code.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

[[ $# -ge 3 ]] || die "usage: run.sh <run-id> <label> <command…>"
run=$(require_run "$1")
safe_name label "$2"
out="$run/evidence/$2"
shift 2
run_env "$run"
cd "$REPO"

printf '%q ' "$@" >"$out.cmd"
echo >>"$out.cmd"
code=0
"$@" >"$out.out" 2>"$out.err" || code=$?
echo "$code" >"$out.exit"
cat "$out.out"
cat "$out.err" >&2
echo "exit $code"
exit "$code"
