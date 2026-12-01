import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "notes",
  sideA: {
    prompt: "notes",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Maintains notes",
})
