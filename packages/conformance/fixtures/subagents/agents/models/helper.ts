import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "helper",
  model: "helper",
  provider: () => {
    throw new Error("Supply a script for helper")
  },
})
