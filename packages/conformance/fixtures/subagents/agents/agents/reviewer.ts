import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "reviewer",
  sideA: { prompt: "reviewer", stopOnResponse: true, sessionStop: { name: "finish", messageProperty: "result" } },
  sideB: { human: true },
})
