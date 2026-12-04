import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "lead",
  sideA: { handler: "serve", subagents: [{ agent: "standardagent-gate/gate", as: "gate" }] },
  sideB: { human: true },
})
