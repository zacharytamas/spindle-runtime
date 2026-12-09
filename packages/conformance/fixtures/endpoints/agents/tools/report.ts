import { defineTool } from "@standardagents/spec"
import { read } from "../../gate.ts"

export default defineTool({
  description: "Report a generated marker from the test gate",
  execute: async (state) => {
    const marker = await read("marker")
    await state.injectMessage({ role: "assistant", content: `observed ${marker}`, silent: true })
    return { status: "success", result: `report ${marker}` }
  },
})
