#!/usr/bin/env bash
# Compiles a packed spindle-runtime tarball into one executable for the machine that runs this script.
# Writes THIRD-PARTY-NOTICES.txt beside it.
# bun compile can't cross-compile, so each platform needs its own runner.
set -euo pipefail

scripts=$(cd "$(dirname "$0")" && pwd)
archive=${1:?Pass the path to the spindle-runtime tarball}
outfile=${2:?Pass the path to write the executable to}
unset BUN_OPTIONS NODE_OPTIONS
mkdir -p "$(dirname "$outfile")"
outfile="$(cd "$(dirname "$outfile")" && pwd)/$(basename "$outfile")"
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cp "$archive" "$sandbox/runtime.tgz"
cd "$sandbox"
echo '{"private":true,"type":"module"}' > package.json
npm install --no-audit --no-fund ./runtime.tgz
wasm="$sandbox/node_modules/@jitl/quickjs-ng-wasmfile-release-sync/dist/emscripten-module.wasm"
cd node_modules/spindle-runtime
# Agent projects load from disk. Spindle starts each worker by path, so each one has to be an entry point.
bun compile --aot-allow-code-from-disk --compile-autoload-package-json \
  ./dist/cli/main.js \
  ./dist/platform/code-worker.js \
  ./dist/platform/invocation-guard.js \
  ./dist/platform/invocation-worker.js \
  ./dist/platform/typegen-worker.js \
  --asset "$wasm" --asset package.json --metafile="$sandbox/meta.json" --outfile "$outfile"
node "$scripts/binary-notices.mjs" "$sandbox/meta.json" "$(bun --version)" > "$(dirname "$outfile")/THIRD-PARTY-NOTICES.txt"
