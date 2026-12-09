import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "assistant",
  hooks: ["gate_message"],
  sideA: { prompt: "assistant" },
  sideB: { human: true },
})
