import { defineTool } from "@standardagents/spec"

export default defineTool({
  description: "Read creation arguments",
  execute: async (state) => ({ status: "success", result: JSON.stringify(state.arguments) }),
})
