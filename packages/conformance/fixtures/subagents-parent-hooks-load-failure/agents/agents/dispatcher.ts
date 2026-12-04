import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "dispatcher",
  sideA: {
    handler: "serve",
    subagents: [{ agent: "marker" }, { agent: "standardagent-gate/unavailable", as: "delegate" }],
  },
  sideB: { human: true },
})
