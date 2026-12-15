import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "notes",
  sideA: { handler: "notebook" },
  sideB: { human: true },
})
