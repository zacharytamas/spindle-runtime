import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "planner",
  sideA: { handler: "plan", subagents: [{ agent: "researcher", initUserMessageProperty: "topic" }] },
  sideB: { human: true },
})
