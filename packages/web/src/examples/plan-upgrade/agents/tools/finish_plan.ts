import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Return the Node target and compatibility policy for the package.",
  args: z.object({ package: z.string(), target: z.string(), compatibility: z.string() }),
  execute: async (state, plan) => {
    await state.stopSession({ result: JSON.stringify(plan) })
    return { status: "success", result: "Plan saved." }
  },
})
