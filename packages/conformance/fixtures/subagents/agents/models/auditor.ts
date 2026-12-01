import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "auditor",
  model: "auditor",
  provider: () => {
    throw new Error("Supply a script for auditor")
  },
})
