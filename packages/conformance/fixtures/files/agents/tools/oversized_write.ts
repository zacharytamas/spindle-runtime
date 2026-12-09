import { defineTool } from "@standardagents/spec"

const MiB = 1024 * 1024

// Driven by packages/runtime/scripts/oversized-write-probe.ts, one fresh process per input. SPINDLE_OVERSIZED_INPUT
// picks how one byte over 256 MiB reaches writeFile. The result reports the refusal, the peak RSS growth during the
// refused write, and the stat of the refused path.
export default defineTool({
  description: "Write one byte over the 256 MiB limit and measure the peak RSS growth",
  execute: async (state) => {
    const input = process.env.SPINDLE_OVERSIZED_INPUT
    if (input !== "buffer" && input !== "uint8" && input !== "dataview") {
      return { status: "error", error: "SPINDLE_OVERSIZED_INPUT takes buffer, uint8, or dataview" }
    }
    // Fault in every page before measuring so a copy needs a second set of resident pages.
    const bytes = new Uint8Array(256 * MiB + 1).fill(7)
    const inputs = { buffer: bytes.buffer, uint8: bytes, dataview: new DataView(bytes.buffer) }
    const data = inputs[input]
    const before = process.resourceUsage().maxRSS
    let refusal: string | null = null
    try {
      // Spindle accepts views even though the spec signature omits them.
      await Reflect.apply(state.writeFile, state, ["too-large", data, "application/octet-stream"])
    } catch (error) {
      refusal = error instanceof Error ? error.message : String(error)
    }
    const growthKiB = process.resourceUsage().maxRSS - before
    const file = await state.statFile("too-large")
    return { status: "success", result: JSON.stringify({ refusal, growthKiB, file }) }
  },
})
