import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: "bootstrap_worker",
  prompt: "Answer the question.",
  model: "gated",
  toolDescription: "Work from the original creation payload",
  requiredSchema: z.object({ topic: z.string().trim(), files: z.array(z.string()).optional() }),
})
