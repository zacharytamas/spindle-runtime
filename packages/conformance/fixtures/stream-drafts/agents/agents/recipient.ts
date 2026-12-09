import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "recipient",
  exposeAsTool: true,
  toolDescription: "Take over the conversation",
  hooks: ["visibility"],
  sideA: { prompt: "reply" },
  sideB: { human: true },
})
