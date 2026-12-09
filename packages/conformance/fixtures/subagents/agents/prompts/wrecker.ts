import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "wrecker",
  model: "wrecker",
  toolDescription: "Runs wrecker",
  prompt: "Answer the incoming message.",
  tools: ["noop", "break_history"],
})
