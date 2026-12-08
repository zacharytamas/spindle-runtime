import { defineTool } from "@standardagents/spec"

export default defineTool({
  description: "End the session",
  execute: async (state) => {
    await state.stopSession()
    return { status: "success", result: "ended" }
  },
})
