import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "finisher",
  sideA: {
    prompt: "finisher",
    stopOnResponse: true,
    sessionStop: { name: "finish", messageProperty: "result", attachmentsProperty: "files" },
    sessionStatus: { name: "update_status", messageProperty: "status" },
  },
  sideB: { human: true },
})
