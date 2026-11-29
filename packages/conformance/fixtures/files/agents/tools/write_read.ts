import { defineTool } from "@standardagents/spec"

// Lane 1. On trunk writeFile rejects with "It arrives with M3"; the tool reports the rejection as its result.
export default defineTool({
  description: "Write /notes/a.txt and read it back",
  execute: async (state) => {
    try {
      const record = await state.writeFile("/notes/a.txt", "hello", "text/plain")
      const bytes = await state.readFile("/notes/a.txt")
      const text = bytes === null ? null : new TextDecoder().decode(bytes)
      return { status: "success", result: JSON.stringify({ record, text }) }
    } catch (error) {
      return { status: "error", error: error instanceof Error ? error.message : String(error) }
    }
  },
})
