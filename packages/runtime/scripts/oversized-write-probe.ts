import process from "node:process"
import { parseArgs } from "node:util"
import { defineTool, type ThreadState } from "@standardagents/spec"
import { ScriptedProvider } from "../../conformance/src/ScriptedProvider.ts"
import { ok, using } from "../../conformance/src/scenarios/harness.ts"
import { describeCause } from "../src/untrusted.ts"
import { spindleDriver } from "../test/spindle-driver.ts"

const { values } = parseArgs({ options: { input: { type: "string" }, context: { type: "string" } } })
const { input, context } = values
if (input !== "buffer" && input !== "uint8" && input !== "dataview")
  throw new Error("--input takes buffer|uint8|dataview")
if (context !== "rest" && context !== "tool") throw new Error("--context takes rest|tool")

async function write(state: ThreadState) {
  // Fault in every page before measuring so a copy needs a second set of resident pages.
  const bytes = new Uint8Array(256 * 1024 * 1024 + 1).fill(7)
  const data = input === "buffer" ? bytes.buffer : input === "uint8" ? bytes : new DataView(bytes.buffer)
  const before = process.resourceUsage().maxRSS
  let refusal: string | null = null
  try {
    // Spindle accepts views even though the spec signature omits them.
    await Reflect.apply(state.writeFile, state, ["too-large", data, "application/octet-stream"])
  } catch (cause) {
    refusal = describeCause(cause)
  }
  const growthKiB = process.resourceUsage().maxRSS - before
  console.log(JSON.stringify({ refusal, growthKiB, file: await state.statFile("too-large") }))
  return ok("checked")
}

const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
const probe = defineTool({ description: "Measure an oversized write", execute: write })
await using(spindleDriver, { provider, tools: { probe } }, async (session, id) => {
  if (context === "tool") await session.send(id, "probe")
  else await write(await session.state(id))
})
