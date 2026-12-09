import { defineTool } from "@standardagents/spec"

export default defineTool({
  description: "Remove the previous tool result",
  execute: async (state) => {
    const { messages } = await state.getMessages({ order: "desc", includeSilent: true })
    const previous = messages.find((message) => message.role === "tool")
    if (!previous || !(await state.deleteMessage(previous.id))) {
      return { status: "error", error: "No previous tool result to delete" }
    }
    return { status: "success", result: "deleted" }
  },
})
