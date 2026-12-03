import { defineTool } from "@standardagents/spec"
import { z } from "zod"
export default defineTool({
  description: "finish",
  args: z.object({ result: z.string().optional(), files: z.union([z.string(), z.array(z.string())]).optional() }),
  execute: async () => ({ status: "success", result: "ok" }),
})
