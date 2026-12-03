import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "approver",
  sideA: { prompt: "approver", stopOnResponse: true, sessionStop: { name: "finish", messageProperty: "result" } },
  sideB: { human: true },
})
