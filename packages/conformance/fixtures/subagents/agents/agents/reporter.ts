import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "reporter", sideA: { handler: "report" }, sideB: { human: true } })
