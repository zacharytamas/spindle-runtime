import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "pauser",
  model: "pauser",
  toolDescription: "Runs pauser",
  prompt: "Answer the incoming message.",
  tools: ["finish", "update_status", "signal", "noop", "hold"],
})
