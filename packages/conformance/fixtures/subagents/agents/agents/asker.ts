import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "asker",
  sideA: {
    prompt: "asker",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs asker",
})
