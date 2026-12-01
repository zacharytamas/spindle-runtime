import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "asker",
  model: "asker",
  toolDescription: "Runs asker",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "hold", "end_session", "phase_worker"],
})
