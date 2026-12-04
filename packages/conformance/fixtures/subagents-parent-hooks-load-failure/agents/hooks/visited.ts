import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "visited",
  hook: "before_create_message",
  execute: async (state, message) => {
    await state.setValue("partially_installed", true)
    return message
  },
})
