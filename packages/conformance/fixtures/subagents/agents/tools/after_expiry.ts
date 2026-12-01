import { defineTool } from "@standardagents/spec"
import { writeAfterHook } from "../../relay-probe.ts"
export default defineTool({
  description: "Write after the invoking parent hook has returned",
  execute: async (child) => {
    await writeAfterHook(child)
    return { status: "success", result: "write committed" }
  },
})
