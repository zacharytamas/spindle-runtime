import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "crasher",
  model: "crasher",
  toolDescription: "Runs crasher",
  prompt: "Answer the incoming message.",
  tools: [],
})
