import { defineHandler } from "@standardagents/spec"
export default defineHandler({
  description: "Open a research thread",
  execute: async (state) => {
    const result = await state.invokeTool("subagent_create", {
      agent: "researcher",
      name: "relay research",
      arguments: { topic: "relay" },
    })
    await state.setValue("creation", result)
  },
})
