import { writeFileSync } from "node:fs"
import path from "node:path"
import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "bootstrap_birth",
  hook: "after_subagent_created",
  execute: async (_parent, child) => {
    if (process.env.SPINDLE_TEST_BOOTSTRAP_BOUNDARY === "hook-entry") {
      writeFileSync(path.join(process.env.SPINDLE_GATE_DIR ?? ".", "hook-entry"), child.threadId)
      process.kill(process.pid, "SIGKILL")
    }
  },
})
