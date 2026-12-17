import { defineAgent } from "@standardagents/spec"

export default defineAgent({
  name: "refund_triage",
  sideA: {
    prompt: "refund_triage",
    stopTool: "record_decision",
    stopToolResponseProperty: "customerReply",
  },
  sideB: { human: true },
})
