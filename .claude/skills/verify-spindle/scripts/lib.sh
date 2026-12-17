# shellcheck shell=bash disable=SC2034
# Sourced by the other helpers. One place for paths, the run record, process ownership, and the isolated environment.
set -euo pipefail
# Runs hold prompts, replies, and keys: everything a helper or its children create is private to the user.
umask 077

SKILL_DIR=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)
REPO=$(cd "$SKILL_DIR/../../.." && pwd)
CLI="$REPO/packages/runtime/dist/cli/main.js"
ENDPOINT="$REPO/packages/runtime/scripts/recording-endpoint.ts"
# The only project the helpers serve: its spindle_test provider reads SPINDLE_TEST_BASE_URL, so it can only reach the
# run's scripted endpoint. Other projects bring their own providers and could make paid calls.
FIXTURE="$REPO/packages/conformance/fixtures/step-loop"
VERIFY_ROOT=/tmp/spindle-verify
NAME_PATTERN='^[A-Za-z0-9][A-Za-z0-9_-]*$'

die() {
  echo "verify-spindle: $*" >&2
  exit 1
}

# safe_name <kind> <value>: run ids and evidence labels become path components, so they must be one plain component.
safe_name() {
  [[ ${2:-} =~ $NAME_PATTERN ]] || die "$1 '${2:-}' must match $NAME_PATTERN"
}

# run_dir <id>: the run's folder. state/ holds the database, keys, record, and pids; evidence/ survives down.sh.
run_dir() {
  safe_name "run id" "${1:-}"
  echo "$VERIFY_ROOT/$1"
}

# The run record: one value per file in state/, written by up.sh. get fails when the value was never recorded.
put() { printf '%s' "$3" >"$1/state/$2"; }
get() {
  [[ -f $1/state/$2 ]] || die "run $1 has no $2 (not launched in a mode that records it, or torn down)"
  cat "$1/state/$2"
}
has() { [[ -f $1/state/$2 ]]; }

# require_run <id>: the live run's folder, or exit.
require_run() {
  local run
  run=$(run_dir "$1")
  [[ -f $run/.verify-spindle && -d $run/state ]] || die "no live run at $run (launch with up.sh, or it was torn down)"
  echo "$run"
}

build_stamp() { echo "$(git -C "$REPO" rev-parse --short HEAD) $(date -r "$CLI" +%s)"; }

# owned <run> <name>: the process recorded as <name> is alive, has this run's folder in its arguments, and has the
# start time recorded at launch, so a recycled pid never counts as ours.
owned() {
  local pid
  has "$1" "$2.pid" || return 1
  pid=$(get "$1" "$2.pid")
  grep -qF "$1/" <<<"$(ps -o command= -p "$pid" 2>/dev/null)" &&
    [[ $(ps -o lstart= -p "$pid" 2>/dev/null) == "$(get "$1" "$2.start")" ]]
}

# run_env <run>: export the run's isolated environment. No inherited Spindle key, operator file, or provider
# credentials; the step-loop provider points at the run's scripted endpoint when there is one; `spindle` is the build.
run_env() {
  unset SPINDLE_ENCRYPTION_KEY SPINDLE_TEST_BASE_URL SPINDLE_TEST_API_KEY SPINDLE_TEST_MODEL
  unset ANTHROPIC_API_KEY ANTHROPIC_BASE_URL OPENROUTER_API_KEY OPENAI_API_KEY OPENAI_BASE_URL
  export SPINDLE_ENCRYPTION_KEY_FILE="$1/state/key"
  export SPINDLE_CONFIG="$1/state/spindle.toml"
  export XDG_CONFIG_HOME="$1/state/xdg"
  export PATH="$1/state/bin:$PATH"
  export RUN=$1 EVIDENCE="$1/evidence" FIXTURE
  if has "$1" model-url; then
    export SPINDLE_TEST_BASE_URL SPINDLE_TEST_MODEL=scripted
    SPINDLE_TEST_BASE_URL=$(get "$1" model-url)
  fi
}
