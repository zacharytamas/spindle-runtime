import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "handoff",
  model: "gated",
  toolDescription: "Route the conversation",
  prompt: "Delegate to the recipient.",
  tools: ["recipient"],
})
