import { defineHook } from "@standardagents/spec"
import { recordParentHook } from "../../parent-hook-trace.ts"

export default defineHook({
  hook: "before_create_message",
  id: "record_message",
  execute: async (state, message, { source }) => {
    await recordParentHook(state, "record_message", "before_create_message", source)
    return message
  },
})
