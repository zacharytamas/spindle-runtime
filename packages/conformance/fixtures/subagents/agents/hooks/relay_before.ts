import { defineHook } from "@standardagents/spec"
import { startProbe } from "../../relay-probe.ts"

export default defineHook({
  id: "relay_before",
  hook: "before_create_message",
  execute: async (parent, draft) => {
    if (draft.role === "user" && draft.content === "check expired relay") {
      await startProbe(parent)
    }
    return draft
  },
})
