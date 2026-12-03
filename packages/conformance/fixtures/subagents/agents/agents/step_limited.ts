import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "step_limited",
  sideA: { prompt: "step_limited", stopOnResponse: false, sessionStop: { name: "finish", messageProperty: "result" } },
  sideB: { human: true },
})
