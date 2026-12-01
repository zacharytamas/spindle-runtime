import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "broken",
  model: "broken",
  toolDescription: "Runs broken",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "end_session"],
})
