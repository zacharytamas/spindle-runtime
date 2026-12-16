import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "converter",
  sideA: {
    prompt: "converter",
    stopOnResponse: true,
  },
  sideB: { human: true },
})
