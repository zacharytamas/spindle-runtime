import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "echo",
  model: "asker",
  toolDescription: "Runs echo",
  prompt: "Answer the incoming message.",
})
