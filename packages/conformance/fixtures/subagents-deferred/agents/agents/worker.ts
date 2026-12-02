import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "worker",
  sideA: { prompt: "worker", stopOnResponse: true },
  sideB: { human: true },
  toolDescription: "Does one piece of work",
})
