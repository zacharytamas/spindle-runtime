import { defineTool } from "@standardagents/spec"

export default defineTool({
  description: "Read the endpoint's value and replace it",
  execute: async (state) => {
    const value = await state.getValue("current")
    await state.setValue("current", "from tool")
    return { status: "success", result: String(value) }
  },
})
