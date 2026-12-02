import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "auditor",
  model: "auditor",
  toolDescription: "Runs auditor",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "end_session", "signal"],
})
