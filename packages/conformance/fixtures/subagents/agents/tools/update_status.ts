import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "update status",
  args: z.object({ status: z.string() }),
  execute: async () => ({ status: "success", result: "ok" }),
})
