import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "vision", sideA: { prompt: "vision" }, sideB: { human: true } })
