import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "quitter",
  model: "quitter",
  provider: () => {
    throw new Error("Supply a script for quitter")
  },
})
