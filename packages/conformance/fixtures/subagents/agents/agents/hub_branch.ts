import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "hub_branch",
  sideA: {
    prompt: "lead",
    stopOnResponse: true,
    subagents: [{ agent: "hub_leaf", optional: "NEST", immediate: true }],
  },
  sideB: { human: true },
  hooks: ["record_start"],
})
