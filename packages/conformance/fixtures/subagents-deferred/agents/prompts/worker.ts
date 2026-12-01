import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "worker",
  model: "worker",
  toolDescription: "Runs worker",
  prompt: "Answer the incoming message.",
})
