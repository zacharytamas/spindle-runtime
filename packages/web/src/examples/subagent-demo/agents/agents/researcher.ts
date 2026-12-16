import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "researcher",
  toolDescription: "Specialist researcher subagent",
  sideA: {
    prompt: "researcher",
    stopOnResponse: false,
    sessionStop: {
      name: "finish_research",
      messageProperty: "summary",
    },
  },
  sideB: { human: true },
})
