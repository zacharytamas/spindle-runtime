import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "reply",
  model: "gated",
  toolDescription: "Answer a message",
  prompt: "Answer the message.",
})
