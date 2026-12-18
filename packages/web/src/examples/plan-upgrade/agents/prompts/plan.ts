import { definePrompt } from "@standardagents/spec"
import { z } from "zod"

const text = z.string().regex(/\S/u)

export const planInput = z.strictObject({
  package: text,
  target: text.optional(),
  compatibility: text.optional(),
})

export default definePrompt({
  name: "plan",
  toolDescription: "Plan a Node upgrade for one package.",
  model: "offline",
  requiredSchema: z.object({ input: planInput }),
  prompt:
    "Plan a Node upgrade. Ask for the CI target, then the compatibility policy. Skip known facts. Finish the plan when you have both.",
  tools: ["ask_caller", "finish_plan"],
  includeChat: true,
})
