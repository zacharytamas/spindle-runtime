import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "auditor",
  sideA: {
    prompt: "auditor",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs auditor",
})
