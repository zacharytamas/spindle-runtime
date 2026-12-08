import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  execute: async (state, message) => {
    if (message.metadata?.forwarded_from) {
      await state.injectMessage({ role: "assistant", content: "Approve?" })
    } else {
      await state.stopSession({ result: message.content ?? "" })
    }
  },
})
