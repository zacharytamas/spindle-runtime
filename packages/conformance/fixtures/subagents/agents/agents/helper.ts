import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "helper",
  sideA: {
    prompt: "helper",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs helper",
})
