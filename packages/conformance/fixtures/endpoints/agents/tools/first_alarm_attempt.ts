import { defineTool } from "@standardagents/spec"
import alarm from "../effects/alarm.ts"

// Enter the actual effect handler on an M2a direct handle. The crash fixture attaches its persisted row
// to that same direct claim, so it can kill a real first attempt even on a base without an alarm worker.
export default defineTool({
  description: "Enter the first attempt of the crash fixture",
  args: alarm[1],
  execute: async (state, args) => {
    await alarm[2](state, args)
    return { status: "success", result: "finished" }
  },
})
