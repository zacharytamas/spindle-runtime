import { definePrompt } from "@standardagents/spec"

export default definePrompt({
  name: "assistant",
  toolDescription: "Read and write fixture records",
  prompt: "Answer the user.",
  model: "gated",
  includeChat: true,
  variables: [
    { name: "M43B_SENDER_MARKER", type: "secret", required: false, description: "Set in the sending CLI only" },
  ],
  tools: ["exchange", "report"],
})
