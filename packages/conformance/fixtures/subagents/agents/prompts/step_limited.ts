import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "step_limited",
  model: "step_limited",
  toolDescription: "Runs step_limited",
  prompt: "Answer the incoming message.",
  tools: ["finish", "update_status", "signal", "noop", "hold"],
})
