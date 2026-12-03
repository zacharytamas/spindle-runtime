import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "hub_leaf",
  sideA: { prompt: "lead", stopOnResponse: true },
  sideB: { human: true },
  hooks: ["record_start"],
})
