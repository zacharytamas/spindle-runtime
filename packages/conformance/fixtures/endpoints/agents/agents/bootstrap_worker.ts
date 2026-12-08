import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "bootstrap_worker",
  sideA: { prompt: "bootstrap_worker", stopOnResponse: true },
  sideB: { human: true },
})
