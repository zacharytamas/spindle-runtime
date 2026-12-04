import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "lead",
  model: "lead",
  toolDescription: "Runs lead",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "hold", "end_session", "signal", "route"],
})
