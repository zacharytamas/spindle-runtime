import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Finish the research session and return a concise summary.",
  args: z.object({
    summary: z.string().describe("Concise research summary returned to the parent agent"),
  }),
  execute: async (_state, { summary }) => ({
    status: "success",
    result: JSON.stringify({ summary }),
  }),
})
