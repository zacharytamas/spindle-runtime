import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  execute: async (state, message) => {
    await (message.metadata?.forwarded_from
      ? state.injectMessage({ role: "assistant", content: "Approve?" })
      : state.stopSession({ result: message.content ?? "" }))
  },
})
