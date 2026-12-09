import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "record_child",
  hook: "after_subagent_created",
  execute: async (state, child) => {
    await state.setValue("last_child", child.threadId)
  },
})
