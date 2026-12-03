import { defineHook } from "@standardagents/spec"

export default defineHook({
  id: "record_start",
  hook: "after_thread_created",
  execute: async (state) => {
    const starts = await state.getValue("starts")
    await state.setValue("starts", [...(Array.isArray(starts) ? starts : []), state.threadId])
    await state.setValue(
      "children_at_start",
      state.children.map((child) => child.reference),
    )
  },
})
