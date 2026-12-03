import { defineTool } from "@standardagents/spec"

export default defineTool({
  description: "Read the work notebook identifier",
  variables: [{ name: "WORK_ID", type: "text", required: false, scoped: true, description: "Work notebook" }],
  execute: async (state) => ({ status: "success", result: (await state.env("WORK_ID")) ?? "" }),
})
