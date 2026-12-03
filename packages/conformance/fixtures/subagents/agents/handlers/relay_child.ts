import { defineHandler } from "@standardagents/spec"
export default defineHandler({
  description: "Open a research thread",
  execute: async (state, message) => {
    await state.setValue(`received_${message.id}`, message.content)
    if (state.children.length) return
    const result = await state.invokeTool("subagent_create", {
      agent: "researcher",
      name: "relay research",
      arguments: { topic: "relay" },
    })
    await state.setValue("creation", result)
  },
})
