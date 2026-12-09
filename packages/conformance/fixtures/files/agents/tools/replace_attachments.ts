import { defineTool } from "@standardagents/spec"

// M3a-3 lane 5. Rewrites every file under /attachments with each byte inverted. The length stays and the content id
// changes, so a reference to the old bytes falls back to its description.
export default defineTool({
  description: "Replace every attachment with its bytes inverted",
  execute: async (state) => {
    const { entries } = await state.readdirFile("/attachments")
    const replaced: string[] = []
    for (const entry of entries) {
      const bytes = entry.isDirectory ? null : await state.readFile(entry.path)
      if (bytes === null) {
        continue
      }
      await state.writeFile(entry.path, new Uint8Array(bytes).map((byte) => byte ^ 255).buffer, entry.mimeType)
      replaced.push(entry.path)
    }
    return { status: "success", result: JSON.stringify({ replaced }) }
  },
})
