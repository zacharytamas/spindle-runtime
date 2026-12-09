import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "wrecker",
  sideA: { prompt: "wrecker", stopOnResponse: true },
  sideB: { human: true },
})
