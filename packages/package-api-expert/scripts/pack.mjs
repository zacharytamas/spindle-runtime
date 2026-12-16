import { copyFileSync, readFileSync, rmSync } from "node:fs"
import path from "node:path"
import { build } from "rolldown"

const root = path.resolve(import.meta.dirname, "..")
const { name, version, standardagent, dependencies } = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"))
const meta = { packageId: name, version, entryAgents: standardagent.entryAgents, packedAt: Date.now() }

rmSync(path.join(root, "dist"), { recursive: true, force: true })
// Bundle only the provider entry. The host supplies neither a Spindle installation nor source conditions.
await build({
  cwd: root,
  input: "src/definitions.ts",
  platform: "node",
  resolve: {
    alias: { "spindle-runtime": path.resolve(root, "../runtime/src/providers/anthropic.ts") },
    conditionNames: ["spindle-source", "import", "node", "default"],
  },
  external: Object.keys(dependencies),
  output: {
    dir: "dist",
    format: "esm",
    entryFileNames: "index.js",
    chunkFileNames: "[name].js",
    footer: (chunk) => (chunk.isEntry ? `export const __meta = ${JSON.stringify(meta)}` : ""),
  },
})

copyFileSync(path.resolve(root, "../../node_modules/effect/LICENSE"), path.join(root, "dist/Effect-LICENSE"))
