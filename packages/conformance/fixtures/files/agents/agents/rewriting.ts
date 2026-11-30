import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "rewriting", sideA: { prompt: "rewriting" }, sideB: { human: true } })
