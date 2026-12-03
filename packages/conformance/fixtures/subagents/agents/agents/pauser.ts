import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "pauser",
  sideA: { prompt: "pauser", stopOnResponse: true, sessionStop: { name: "finish", messageProperty: "result" } },
  sideB: { human: true },
})
