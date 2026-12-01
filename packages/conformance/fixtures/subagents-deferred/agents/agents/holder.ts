import { defineAgent } from "@standardagents/spec"

// One relationship for each option that a later pull request builds, and one plain relationship for subagent_message.
export default defineAgent({
  name: "holder",
  sideA: {
    prompt: "holder",
    stopOnResponse: true,
    subagents: [
      { agent: "worker" },
      { agent: "worker", as: "block", blocking: true },
      { agent: "worker", as: "transfer", scopedEnv: ["X"] },
      { agent: "worker", as: "files", initAttachmentsProperty: "paths" },
    ],
  },
  sideB: { human: true },
  toolDescription: "Holds the deferred relationships",
})
