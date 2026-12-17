import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: "researcher",
  toolDescription: "Research a topic and call finish_research with a concise summary",
  model: "researcher_model",
  prompt: [
    { type: "text", content: "Research the assigned topic: " },
    { type: "env", property: "topic" },
    { type: "text", content: "\nFinish by calling finish_research with a concise summary." },
  ],
  tools: ["finish_research"],
  toolChoice: "required",
  requiredSchema: z.object({
    topic: z.string(),
    label: z.string().optional(),
  }),
  includeChat: true,
})
