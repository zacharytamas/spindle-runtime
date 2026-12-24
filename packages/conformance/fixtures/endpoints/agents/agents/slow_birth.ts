import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "slow_birth",
  hooks: ["never_settles"],
  sideA: { prompt: "assistant" },
  sideB: { human: true },
})
