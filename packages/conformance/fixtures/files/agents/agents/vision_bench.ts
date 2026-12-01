import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "vision_bench",
  sideA: { prompt: "vision_bench", stopOnResponse: false, maxSteps: 200 },
  sideB: { human: true },
})
