import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "keeper",
  model: "keeper",
  toolDescription: "Runs keeper",
  prompt: "Answer the incoming message.",
  tools: ["reveal", "finish"],
})
