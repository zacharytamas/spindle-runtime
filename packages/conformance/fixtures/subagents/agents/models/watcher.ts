import { defineModel } from "@standardagents/spec"

export default defineModel({
  name: "watcher",
  model: "watcher",
  provider: () => {
    throw new Error("Supply a script for watcher")
  },
})
