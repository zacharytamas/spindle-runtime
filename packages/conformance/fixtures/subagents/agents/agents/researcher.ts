import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "researcher",
  sideA: {
    prompt: "researcher",
    stopOnResponse: true,
  },
  sideB: {
    prompt: "review_topic",
    stopOnResponse: true,
  },
  toolDescription: "Runs researcher",
  maxSessionTurns: 2,
  hooks: ["initialize"],
})
