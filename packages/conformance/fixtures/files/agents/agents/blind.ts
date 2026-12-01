import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "blind", sideA: { prompt: "blind" }, sideB: { human: true } })
