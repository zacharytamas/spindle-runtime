import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "give up",
  args: z.object({ reason: z.string().optional() }),
  execute: async () => ({ status: "success", result: "ok" }),
})
