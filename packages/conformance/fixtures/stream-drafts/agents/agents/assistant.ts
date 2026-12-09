import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "assistant",
  sideA: { prompt: "handoff" },
  sideB: { human: true },
})
