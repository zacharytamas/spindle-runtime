import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Wait a bounded interval",
  args: z.object({ millis: z.number().int().min(1).max(15_000) }),
  execute: async (_state, { millis }) => {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, millis)
    })
    return { status: "success", result: "resumed" }
  },
})
