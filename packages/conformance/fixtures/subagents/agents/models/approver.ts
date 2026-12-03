import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "approver",
  model: "approver",
  provider: () => {
    throw new Error("Supply a script for approver")
  },
})
