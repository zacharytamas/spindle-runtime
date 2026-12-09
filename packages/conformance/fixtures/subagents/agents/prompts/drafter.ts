import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "drafter",
  model: "drafter",
  toolDescription: "Runs drafter",
  prompt: "Answer the incoming message.",
  tools: ["pass"],
})
