import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "notes",
  model: "notes",
  toolDescription: "Runs notes",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "hold", "end_session"],
})
