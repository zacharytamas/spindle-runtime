import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "signer",
  sideA: { human: true },
  sideB: { prompt: "signer", stopOnResponse: true, sessionStop: { name: "finish", messageProperty: "result" } },
})
