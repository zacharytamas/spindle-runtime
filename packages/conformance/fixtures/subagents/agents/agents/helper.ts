import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "helper",
  sideA: {
    prompt: "helper",
    stopOnResponse: true,
  },
  sideB: {
    human: true,
  },
  exposeAsTool: true,
  parentHooks: [
    { hook: "record_message", reason: "Record messages on the parent." },
    { hook: "record_birth", reason: "Record parent creation." },
  ],
  toolDescription: "Runs helper",
})
