import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "holder",
  sideA: {
    prompt: "holder",
    stopOnResponse: true,
    subagents: [{ agent: "worker", as: "transfer", scopedEnv: ["X"] }],
  },
  sideB: { human: true },
  toolDescription: "Holds the deferred relationships",
})
