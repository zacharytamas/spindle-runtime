import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "phase_worker",
  sideA: {
    prompt: "phase_review",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs phase_worker",
  exposeAsTool: true,
})
