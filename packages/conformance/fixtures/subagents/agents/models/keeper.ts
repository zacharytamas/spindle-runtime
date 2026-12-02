import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "keeper",
  model: "keeper",
  provider: () => {
    throw new Error("Supply a script for keeper")
  },
})
