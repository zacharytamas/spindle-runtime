#!/usr/bin/env bash
set -euo pipefail

archive=${1:?Pass the path to the spindle-runtime tarball}
version=$(node -p "require('./packages/runtime/package.json').version")
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cp "$archive" "$sandbox/runtime.tgz"
cd "$sandbox"
echo '{"private":true}' > package.json
npm install --no-audit --no-fund ./runtime.tgz
runtime=node_modules/spindle-runtime
for file in README.md LICENSE dist/index.d.ts; do
  test -s "$runtime/$file"
done
node --input-type=module -e 'import "spindle-runtime"'
cli="$sandbox/node_modules/.bin/spindle"
"$cli" --version | grep -F "spindle v$version (spec " | grep -F 'platform node)'
bun "$runtime/dist/cli/main.js" --version | grep -F "spindle v$version (spec " | grep -F 'platform bun)'
"$cli" init demo
cd demo
test "$(node -p "require('./package.json').dependencies['spindle-runtime']")" = "$version"
npm install --no-audit --no-fund ../runtime.tgz
"$cli" validate . --list
"$cli" run demo --script scripts/sample.json -m "Save status as ready" | grep -F 'Saved status as ready.'
