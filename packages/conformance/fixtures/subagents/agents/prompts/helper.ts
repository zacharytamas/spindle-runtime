import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "helper",
  model: "helper",
  toolDescription: "Runs helper",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "end_session"],
})
