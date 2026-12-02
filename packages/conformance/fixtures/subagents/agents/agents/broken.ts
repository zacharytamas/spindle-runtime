import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "broken",
  sideA: {
    prompt: "broken",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs broken",
  hooks: ["broken_start"],
})
