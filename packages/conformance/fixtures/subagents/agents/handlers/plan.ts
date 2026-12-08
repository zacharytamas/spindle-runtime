import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  execute: async (state, message) => {
    if (message.subagent_id) {
      await state.stopSession({ result: message.content ?? "" })
    } else {
      await state.invokeTool("subagent_create", {
        agent: "researcher",
        name: "research",
        arguments: { topic: "investigate" },
      })
    }
  },
})
