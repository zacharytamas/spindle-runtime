import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "drafter",
  sideA: { prompt: "drafter", stopOnResponse: true, stopTool: "pass" },
  sideB: { human: true },
  maxSessionTurns: 1,
})
