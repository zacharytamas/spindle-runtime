import { defineTool } from "@standardagents/spec"
import { z } from "zod"

export default defineTool({
  description: "Convert a temperature between Celsius and Fahrenheit and store the latest result.",
  args: z.object({
    value: z.number().describe("Temperature value to convert"),
    from: z.enum(["C", "F"]).describe("Input unit"),
  }),
  execute: async (state, { value, from }) => {
    const converted = from === "C" ? (value * 9) / 5 + 32 : ((value - 32) * 5) / 9
    const to = from === "C" ? "F" : "C"
    const record = { input: { value, unit: from }, output: { value: Number(converted.toFixed(1)), unit: to } }
    await state.setValue("last_conversion", record)
    return { status: "success", result: JSON.stringify(record) }
  },
})
