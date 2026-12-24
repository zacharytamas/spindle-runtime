#!/usr/bin/env bash
# Runs a compiled spindle executable with neither Node nor Bun on its path. Each step after run needs an embedded worker.
set -euo pipefail

binary=${1:?Pass the path to the spindle executable}
archive=${2:?Pass the path to the spindle-runtime tarball}
version=$(node -p "require('./packages/runtime/package.json').version")
sandbox=$(mktemp -d)
trap 'rm -rf "$sandbox"' EXIT
cp "$binary" "$sandbox/spindle"
cp "$archive" "$sandbox/runtime.tgz"
touch "$sandbox/operator.toml"
cd "$sandbox"
cli() {
  env -i HOME="$sandbox" PATH=/usr/bin:/bin SPINDLE_CONFIG="$sandbox/operator.toml" "$sandbox/spindle" "$@"
}

cli --version | grep -F "spindle v$version (spec " | grep -F 'platform bun)'
cli init demo
cd demo
npm install --no-audit --no-fund ../runtime.tgz
cli validate . --list
cli run demo --script scripts/sample.json -m "Save status as ready" | grep -F 'Saved status as ready.'

cli types .
test -s .agents/types.d.ts

cat > agents/tools/save_note.ts <<'EOF'
import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Double a number in the sandbox.",
  args: z.object({ key: z.string(), value: z.string() }),
  execute: async (state) => {
    const outcome = await state.runCode("export const double = (n: number) => n * 2", {
      language: "typescript",
      execute: { fn: "double", args: [21] },
    })
    return { status: "success", result: `sandbox ${outcome.status} ${outcome.result}` }
  },
})
EOF
cli run demo --script scripts/sample.json -m "Double it" 2>&1 | grep -F 'sandbox success 42'

cat > agents/models/default.ts <<'EOF'
export default {
  name: "default",
  model: "echo",
  provider: () => ({
    name: "echo",
    specificationVersion: "1",
    async generate() {
      throw new Error("stream only")
    },
    async stream({ messages }) {
      return (async function* () {
        yield { type: "content-delta", delta: `echo ${messages.at(-1).content}` }
        yield { type: "finish", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 } }
      })()
    },
  }),
}
EOF
cat > "$sandbox/operator.toml" <<EOF
[tools.demo]
project = "$sandbox/demo"
agent = "demo"
completion = "reply"
EOF
cli invoke demo --message "from a worker" | grep -F 'echo from a worker'
