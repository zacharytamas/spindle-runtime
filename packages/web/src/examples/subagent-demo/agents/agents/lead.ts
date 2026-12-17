import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "lead",
  sideA: {
    prompt: "lead",
    stopOnResponse: true,
    subagents: [
      {
        agent: "researcher",
        as: "researcher",
        blocking: true,
        maxInstances: 1,
        initUserMessageProperty: "topic",
        initAgentNameProperty: "label",
      },
    ],
  },
  sideB: { human: true },
})
