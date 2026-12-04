import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "watcher",
  sideA: {
    prompt: "watcher",
    stopOnResponse: true,
    subagents: [{ agent: "leaf_marker" }],
  },
  sideB: {
    human: true,
  },
  exposeAsTool: true,
  parentHooks: [
    { hook: "record_message", reason: "Record messages on the parent." },
    { hook: "record_birth", reason: "Record parent creation." },
  ],
  toolDescription: "Runs watcher",
})
