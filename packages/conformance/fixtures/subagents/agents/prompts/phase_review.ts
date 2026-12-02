import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: "phase_review",
  model: "phase_worker",
  toolDescription: "Runs phase_worker",
  prompt: [
    {
      type: "text",
      content: "Topic: ",
    },
    {
      type: "env",
      property: "topic",
    },
    {
      type: "include",
      prompt: "included_topic",
    },
  ],
  tools: ["tree", "read_arguments", "pause_step", "end_session"],
  requiredSchema: z.strictObject({ phase: z.string(), topic: z.string().optional() }),
})
