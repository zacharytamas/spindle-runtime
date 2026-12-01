import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "reviewer",
  exposeAsTool: true,
  toolDescription: "Transfer the thread to the reviewer",
  sideA: { prompt: "reviewer" },
  sideB: { human: true },
})
