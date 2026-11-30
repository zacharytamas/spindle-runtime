import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "dropping", sideA: { prompt: "dropping" }, sideB: { human: true } })
