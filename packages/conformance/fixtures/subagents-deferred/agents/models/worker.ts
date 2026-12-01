import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "worker",
  model: "worker",
  provider: () => {
    throw new Error("Supply a script for worker")
  },
})
