import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "package_api_expert",
  sideA: {
    prompt: "package_api_expert",
    stopOnResponse: false,
    maxSteps: 16,
  },
  sideB: { human: true },
})
