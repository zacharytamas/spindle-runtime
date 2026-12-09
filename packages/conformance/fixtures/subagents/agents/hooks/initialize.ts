import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "initialize",
  hook: "after_thread_created",
  execute: async (state) => {
    await state.setValue(
      "first_history",
      (await state.getMessages()).messages.map((m) => m.content),
    )
  },
})
