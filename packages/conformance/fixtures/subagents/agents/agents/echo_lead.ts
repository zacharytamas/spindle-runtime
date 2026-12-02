import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "echo_lead",
  sideA: { prompt: "lead", stopOnResponse: true, subagents: [{ agent: "echo" }] },
  sideB: { human: true },
  toolDescription: "Runs echo_lead",
})
