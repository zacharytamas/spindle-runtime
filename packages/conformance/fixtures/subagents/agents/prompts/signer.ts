import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "signer",
  model: "signer",
  toolDescription: "Runs signer",
  prompt: "Answer the incoming message.",
  tools: ["finish", "update_status", "signal", "noop", "hold"],
})
