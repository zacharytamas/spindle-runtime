import { defineTool } from "@standardagents/spec"
import { z } from "zod"

const reference = z.object({
  type: z.literal("file"),
  id: z.string(),
  path: z.string(),
  name: z.string(),
  mimeType: z.string(),
  size: z.number(),
  width: z.number().optional(),
  height: z.number().optional(),
  description: z.string().optional(),
})

export default defineTool({
  description: "finish",
  args: z.object({
    result: z.string().optional(),
    files: z.union([z.string(), z.array(z.union([z.string(), reference]))]).optional(),
  }),
  execute: async () => ({ status: "success", result: "ok" }),
})
