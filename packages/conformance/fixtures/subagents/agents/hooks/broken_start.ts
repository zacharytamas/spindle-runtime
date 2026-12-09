import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "broken_start",
  hook: "after_thread_created",
  execute: async () => {
    throw new Error("broken initialization")
  },
})
