#!/usr/bin/env bash
# env.sh <run-id>
# Prints export lines for a shell that drives the CLI against this run: eval "$(.claude/skills/verify-spindle/scripts/env.sh <run-id>)"
# Sets RUN, EVIDENCE, repo, cli, fixture, the run's encryption key file and operator file, and the scripted model endpoint.
# shellcheck source-path=SCRIPTDIR source=lib.sh
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

run=$(run_dir "${1:-}")
load_run "$run"
cat <<EOF
unset SPINDLE_ENCRYPTION_KEY
export RUN='$run' EVIDENCE='$run/evidence' repo='$REPO' cli='$CLI' fixture='$FIXTURE'
export SPINDLE_ENCRYPTION_KEY_FILE='$SPINDLE_ENCRYPTION_KEY_FILE' SPINDLE_CONFIG='$SPINDLE_CONFIG' XDG_CONFIG_HOME='$XDG_CONFIG_HOME'
export SPINDLE_TEST_BASE_URL='$SPINDLE_TEST_BASE_URL' SPINDLE_TEST_MODEL='$SPINDLE_TEST_MODEL'
EOF
