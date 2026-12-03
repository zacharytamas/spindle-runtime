import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "clerk", sideA: { handler: "approval" }, sideB: { human: true } })
