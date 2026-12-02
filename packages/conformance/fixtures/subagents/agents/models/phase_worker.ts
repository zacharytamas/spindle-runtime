import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "phase_worker",
  model: "phase_worker",
  provider: () => {
    throw new Error("Supply a script for phase_worker")
  },
})
