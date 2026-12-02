import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "watcher",
  model: "watcher",
  toolDescription: "Runs watcher",
  prompt: "Answer the incoming message.",
  tools: ["tree", "read_arguments", "pause_step", "end_session"],
})
