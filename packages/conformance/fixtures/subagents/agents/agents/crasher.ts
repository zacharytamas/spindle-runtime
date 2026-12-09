import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "crasher",
  sideA: { prompt: "crasher", stopOnResponse: true },
  sideB: { human: true },
})
