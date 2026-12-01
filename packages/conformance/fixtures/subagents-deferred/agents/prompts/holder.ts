import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "holder",
  model: "holder",
  toolDescription: "Runs holder",
  prompt: "Answer the incoming message.",
})
