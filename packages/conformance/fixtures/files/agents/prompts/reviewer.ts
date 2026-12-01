import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: "reviewer",
  toolDescription: "Reviews a file",
  model: "lane",
  prompt: "Review the attached file.",
  requiredSchema: z.object({ file: z.string() }),
})
