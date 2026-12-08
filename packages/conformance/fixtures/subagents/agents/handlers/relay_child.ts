import { defineHandler } from "@standardagents/spec"

export default defineHandler({
  description: "Open a research thread",
  execute: async (state, message) => {
    await state.setValue(`received_${message.id}`, message.content)
    if (message.content === "review twice") {
      const answers = await Promise.all(
        ["first", "second"].map((topic) =>
          state.invokeTool("subagent_create", { agent: "reviewer", name: topic, arguments: { topic } }),
        ),
      )
      await state.setValue("reviews", answers)
      return
    }
    if (state.children.length) {
      return
    }
    const result = await state.invokeTool("subagent_create", {
      agent: "researcher",
      name: "relay research",
      arguments: { topic: "relay" },
    })
    await state.setValue("creation", result)
  },
})
