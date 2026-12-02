import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "crasher",
  model: "crasher",
  provider: () => {
    throw new Error("Supply a script for crasher")
  },
})
