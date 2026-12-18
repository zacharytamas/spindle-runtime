import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Ask the caller for one missing detail.",
  args: z.object({
    id: z.enum(["target", "compatibility"]),
    prompt: z.string(),
    progress: z.string().optional(),
  }),
  execute: async (_state, { id, prompt, progress }) => {
    const turn = { questions: [{ id, prompt }], progress }
    return { status: "success", result: JSON.stringify({ turn }) }
  },
})
