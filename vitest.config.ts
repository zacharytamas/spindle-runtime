import { randomBytes } from "node:crypto"
import { rmSync } from "node:fs"
import path from "node:path"
import { defaultServerConditions } from "vite"
import { defineConfig } from "vitest/config"

const runtime = process.versions.bun === undefined ? "node" : "bun"

// Quality review finding 1: the suite's inline key below and a caller's exported key file would be two settings, which
// rule 33 refuses. Workers inherit this process's environment, so drop the file before they start.
delete process.env.SPINDLE_ENCRYPTION_KEY_FILE

// Every command the suite starts strips and compiles the same source files, so Node shares the result between them. Tests
// also load files from temporary directories, which no later run can reuse, so each run starts with an empty cache.
const compileCache = path.resolve("node_modules/.cache/spindle/compile")
rmSync(compileCache, { recursive: true, force: true })

export default defineConfig({
  ssr: {
    resolve: {
      // Bun's resolver applies the `bun` condition, but Vite resolves with its own list.
      conditions: ["spindle-source", ...(runtime === "bun" ? ["bun"] : []), ...defaultServerConditions],
    },
  },
  test: {
    // Keep full test.each / test.for titles so packages/conformance/ledger.json matches every scenario name verbatim.
    taskTitleValueFormatTruncate: Number.POSITIVE_INFINITY,
    // Many tests start commands of their own, so a worker per core overloads a developer's machine: half as many finish
    // sooner, on less CPU time and memory. CI runners have few cores and nothing else to run, so they keep the default.
    ...(process.env.CI ? {} : { maxWorkers: "50%" }),
    setupFiles: ["packages/runtime/test/setup.ts"],
    // Design note rule 33: a file database needs a key. The suite makes one per run, and every command and probe it starts
    // inherits it. A test that needs another key, or none, sets the variable on the process it starts.
    env: {
      SPINDLE_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
      // Effect treats an empty setting as absent. A fresh absolute XDG path keeps workers and their children
      // from falling back to the user's routes under HOME. Route fixtures can override either setting.
      SPINDLE_CONFIG: "",
      XDG_CONFIG_HOME: path.resolve("node_modules/.cache/spindle", randomBytes(16).toString("hex")),
      NODE_COMPILE_CACHE: compileCache,
    },
    projects: [
      {
        extends: true,
        test: {
          name: runtime,
          isolate: true,
          include: ["packages/runtime/test/platform.test.ts", "packages/runtime/test/execution/durable-stop.test.ts"],
        },
      },
      {
        extends: true,
        test: {
          name: `${runtime}-shared`,
          isolate: false,
          restoreMocks: true,
          unstubEnvs: true,
          include: ["packages/*/test/**/*.test.ts"],
          exclude: ["packages/runtime/test/platform.test.ts", "packages/runtime/test/execution/durable-stop.test.ts"],
        },
      },
    ],
  },
})
