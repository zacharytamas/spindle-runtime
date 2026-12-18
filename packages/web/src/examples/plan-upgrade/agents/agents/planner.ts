import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "planner",
  sideA: { prompt: "plan", stopTool: "ask_caller", stopToolResponseProperty: "turn" },
  sideB: { human: true },
})
