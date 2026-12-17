import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "effect_v4_expert",
  sideA: {
    prompt: "effect_v4_expert",
    stopOnResponse: false,
    maxSteps: 16,
  },
  sideB: { human: true },
})
