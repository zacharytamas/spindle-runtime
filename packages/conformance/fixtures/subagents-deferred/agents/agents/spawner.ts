import { defineAgent } from "@standardagents/spec"

// An agent with an immediate relationship, which M3b-1 refuses to create.
export default defineAgent({
  name: "spawner",
  sideA: { prompt: "worker", subagents: [{ agent: "worker", immediate: true }] },
  sideB: { human: true },
  toolDescription: "Spawns a worker at creation",
})
