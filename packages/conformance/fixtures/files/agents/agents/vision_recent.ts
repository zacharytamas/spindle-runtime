import { defineAgent } from "@standardagents/spec"

export default defineAgent({ name: "vision_recent", sideA: { prompt: "vision_recent" }, sideB: { human: true } })
