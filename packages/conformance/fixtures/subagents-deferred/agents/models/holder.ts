import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "holder",
  model: "holder",
  provider: () => {
    throw new Error("Supply a script for holder")
  },
})
