import { defineAgent } from "@standardagents/spec"
export default defineAgent({
  name: "keeper",
  sideA: { prompt: "keeper", stopOnResponse: true, sessionStop: { name: "finish", messageProperty: "result" } },
  sideB: { human: true },
  hooks: ["keeper_init"],
})
