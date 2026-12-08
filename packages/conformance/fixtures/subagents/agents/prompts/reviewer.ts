import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: "reviewer",
  model: "reviewer",
  toolDescription: "Runs reviewer",
  prompt: "Answer the incoming message.",
  requiredSchema: z.object({ topic: z.string() }),
  tools: ["finish", "update_status", "signal", "noop", "hold"],
})
