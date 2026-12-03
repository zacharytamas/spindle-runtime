import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "finisher",
  model: "finisher",
  provider: () => {
    throw new Error("Supply a script for finisher")
  },
})
