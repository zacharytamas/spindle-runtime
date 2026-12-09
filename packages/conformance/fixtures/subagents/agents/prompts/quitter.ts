import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "quitter",
  model: "quitter",
  toolDescription: "Runs quitter",
  prompt: "Answer the incoming message.",
  tools: ["give_up"],
})
