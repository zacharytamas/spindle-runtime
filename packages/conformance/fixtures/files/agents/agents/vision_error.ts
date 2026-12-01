import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "vision_error", sideA: { prompt: "vision_error" }, sideB: { human: true } })
