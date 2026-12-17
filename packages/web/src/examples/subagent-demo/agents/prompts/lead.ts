import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "lead",
  toolDescription: "Coordinate research work across subagents",
  model: "lead_model",
  prompt: "Delegate research questions to the researcher subagent using subagent_create, then answer the user.",
  includeChat: true,
})
