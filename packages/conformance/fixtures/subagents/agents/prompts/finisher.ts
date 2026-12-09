import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "finisher",
  model: "finisher",
  toolDescription: "Runs finisher",
  prompt: "Answer the incoming message.",
  tools: ["finish", "update_status", "signal", "noop", "hold"],
})
