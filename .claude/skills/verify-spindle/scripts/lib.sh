# shellcheck shell=bash disable=SC2034
# Sourced by the other helpers. Resolves repo paths and isolates every Spindle process from the caller's environment.
set -euo pipefail

SKILL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REPO=$(cd "$SKILL_DIR/../../.." && pwd)
CLI="$REPO/packages/runtime/dist/cli/main.js"
ENDPOINT="$REPO/packages/runtime/scripts/recording-endpoint.ts"
FIXTURE="$REPO/packages/conformance/fixtures/step-loop"
VERIFY_ROOT=${SPINDLE_VERIFY_ROOT:-/tmp/spindle-verify}

die() {
  echo "verify-spindle: $*" >&2
  exit 1
}

# run_dir <id>: the run's folder. state/ holds the database, key, and pids; evidence/ holds proof and survives down.sh.
run_dir() {
  [[ -n ${1:-} ]] || die "missing run id"
  echo "$VERIFY_ROOT/$1"
}

# isolate <run>: one encryption key, one operator file, and no provider settings inherited from the caller.
isolate() {
  local run=$1
  unset SPINDLE_ENCRYPTION_KEY
  export SPINDLE_ENCRYPTION_KEY_FILE="$run/state/key"
  export SPINDLE_CONFIG="$run/state/spindle.toml"
  export XDG_CONFIG_HOME="$run/state/xdg"
}

# load_run <run>: isolate, then point the fixture's spindle_test provider at the run's scripted model endpoint.
load_run() {
  local run=$1
  [[ -f $run/state/env ]] || die "no live state at $run (launch with up.sh)"
  isolate "$run"
  # shellcheck disable=SC1091
  source "$run/state/env"
  export SPINDLE_TEST_BASE_URL=$MODEL_URL SPINDLE_TEST_MODEL=scripted
}
