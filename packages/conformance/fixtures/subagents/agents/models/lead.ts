import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "lead",
  model: "lead",
  provider: () => {
    throw new Error("Supply a script for lead")
  },
})
