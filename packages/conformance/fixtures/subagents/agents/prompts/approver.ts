import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "approver",
  model: "approver",
  toolDescription: "Runs approver",
  prompt: "Answer the incoming message.",
  tools: ["finish", "update_status", "signal", "noop", "hold"],
})
