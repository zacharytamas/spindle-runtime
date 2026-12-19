import { readFileSync, rmSync } from "node:fs"
import path from "node:path"
import process from "node:process"
import { build } from "rolldown"

// Node refuses to strip types from a file under node_modules, so the published package ships JavaScript. The bundle
// keeps every dependency external: the host installs @standardagents/spec, zod and the provider it loads.
const root = path.resolve(import.meta.dirname, "..")
const { version } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as { version: string }
// Tests pass another directory so a build never touches the checkout.
const outDir = path.resolve(process.argv[2] ?? path.join(root, "dist"))

rmSync(outDir, { recursive: true, force: true })
await build({
  cwd: root,
  input: path.join(root, "src/index.ts"),
  platform: "node",
  external: [/^node:/u, "@standardagents/spec", "zod", "spindle-runtime/openai-compatible"],
  resolve: { conditionNames: ["spindle-source", "import", "node", "default"] },
  transform: {
    define: {
      __PACKAGE_VERSION__: JSON.stringify(version),
      __PACKED_AT__: String(Date.now()),
    },
  },
  // One directory keeps the methodologies, which src/methodologies.ts finds at ../methodologies/, one level up.
  output: { dir: outDir, format: "esm", codeSplitting: false },
})
