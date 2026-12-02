import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "watcher",
  sideA: {
    prompt: "watcher",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  toolDescription: "Runs watcher",
})
