import { randomBytes } from "node:crypto"
import { defaultServerConditions } from "vite"
import { defineConfig } from "vitest/config"

const runtime = process.versions.bun === undefined ? "node" : "bun"

export default defineConfig({
  ssr: {
    resolve: {
      // Bun's resolver applies the `bun` condition, but Vite resolves with its own list.
      conditions: ["spindle-source", ...(runtime === "bun" ? ["bun"] : []), ...defaultServerConditions],
    },
  },
  test: {
    name: runtime,
    setupFiles: ["packages/runtime/test/setup.ts"],
    include: ["packages/*/test/**/*.test.ts"],
    // Design note rule 33: a file database needs a key. The suite makes one per run, and every command and probe it starts
    // inherits it. A test that needs another key, or none, sets the variable on the process it starts.
    env: { SPINDLE_ENCRYPTION_KEY: randomBytes(32).toString("base64") },
  },
})
