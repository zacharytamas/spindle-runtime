import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  description: "Report the delivered message",
  execute: async (state, message) => {
    await state.stopSession({ result: `handled ${message.content}` })
  },
})
