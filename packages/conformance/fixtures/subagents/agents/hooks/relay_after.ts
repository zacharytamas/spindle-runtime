import { existsSync } from "node:fs"
import path from "node:path"
import { defineHook } from "@standardagents/spec"
import { releaseProbe } from "../../relay-probe.ts"

export default defineHook({
  id: "relay_after",
  hook: "after_create_message",
  execute: async (parent, message) => {
    if (
      message.role === "assistant" &&
      message.content === "Lead settled." &&
      process.env.SPINDLE_GATE_DIR &&
      existsSync(path.join(process.env.SPINDLE_GATE_DIR, "hold-final-response"))
    ) {
      await parent.invokeTool("hold", { name: "final-response", watch: true })
    }
    if (message.role === "user" && message.content === "check expired relay") {
      await releaseProbe(parent)
    }
  },
})
