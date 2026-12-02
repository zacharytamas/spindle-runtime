import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  description: "Reply from side B of the echo child",
  execute: async (state) => {
    await state.injectMessage({ role: "user", content: "Echo handler reply." })
  },
})
