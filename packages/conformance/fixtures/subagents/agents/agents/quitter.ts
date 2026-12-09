import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "quitter",
  sideA: { prompt: "quitter", stopOnResponse: true, sessionFail: { name: "give_up", messageProperty: "reason" } },
  sideB: { human: true },
})
