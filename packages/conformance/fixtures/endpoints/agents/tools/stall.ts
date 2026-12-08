import { defineTool } from "@standardagents/spec"
import { mark, wait } from "../../gate.ts"

// M4-3b fix rounds 1 and 2, F8: a tool whose work outlasts any endpoint deadline until the test releases it. It marks
// its end, so the test can wait for it before the gate directory goes.
export default defineTool({
  description: "Wait for the test to release the tool",
  execute: async () => {
    await mark("tool-entered")
    await wait("tool-release")
    await mark("tool-done")
    return { status: "success", result: "released" }
  },
})
