import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "marker",
  exposeAsTool: true,
  toolDescription: "Detect partial installation",
  sideA: { handler: "serve" },
  sideB: { human: true },
  parentHooks: [{ hook: "visited", reason: "Record an accepted delivery.", stage: "before_parent" }],
})
