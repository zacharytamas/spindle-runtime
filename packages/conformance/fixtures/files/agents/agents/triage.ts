import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "triage", sideA: { prompt: "triage" }, sideB: { human: true } })
