import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

export default definePrompt({
  name: "researcher",
  model: "researcher",
  toolDescription: "Runs researcher",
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
  tools: ["tree", "read_arguments", "pause_step", "hold", "end_session"],
  requiredSchema: z.object({
    topic: z.string(),
    label: z.string().optional(),
    files: z.union([z.string(), z.array(z.string())]).optional(),
  }),
})
