import { existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { defineModel } from "@standardagents/spec"
import gated from "../../../queue/agents/models/gated.ts"

export default defineModel({
  name: "drafter",
  model: "drafter",
  provider: (config) => {
    const dir = process.env.SPINDLE_GATE_DIR
    if (!dir || !existsSync(join(dir, "hold-metadata")) || typeof gated.provider !== "function") {
      throw new Error("Supply a script for drafter")
    }
    const provider = gated.provider(config)
    return {
      ...provider,
      getResponseMetadata: async (_summary, signal) => {
        writeFileSync(join(dir, "metadata-entered"), "")
        const until = Date.now() + 15_000
        while (!existsSync(join(dir, "release-metadata"))) {
          if (signal?.aborted || Date.now() >= until) {
            throw new Error("Metadata gate expired")
          }
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 10)
          })
        }
        return {}
      },
    }
  },
})
