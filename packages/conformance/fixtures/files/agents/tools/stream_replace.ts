import { defineTool } from "@standardagents/spec"

const MiB = 1024 * 1024

// Lane 9. Reads two chunks of a 5 MiB file, replaces the file, and reads again.
export default defineTool({
  description: "Stream a file while it is replaced",
  execute: async (state) => {
    await state.writeFile("/big.bin", new Uint8Array(5 * MiB), "application/octet-stream")
    const stream = await state.readFileStream("/big.bin")
    if (stream === null) {
      return { status: "error", error: "no stream" }
    }
    const iterator = stream[Symbol.asyncIterator]()
    const seen: { index: number; totalChunks: number }[] = []
    for (let n = 0; n < 2; n++) {
      const { value } = await iterator.next()
      if (value) {
        seen.push({ index: value.index, totalChunks: value.totalChunks })
      }
    }
    await state.writeFile("/big.bin", "replaced", "text/plain")
    let third: string
    try {
      await iterator.next()
      third = "READ SUCCEEDED"
    } catch (error) {
      third = error instanceof Error ? error.message : String(error)
    }
    return { status: "success", result: JSON.stringify({ seen, third }) }
  },
})
