#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"
import process from "node:process"
import { parseArgs } from "node:util"
import { Effect, Layer } from "effect"
import { PlatformLive, SqliteLive } from "#platform"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { readResult } from "#runtime/execution/tools.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { isFunctionTool, lookup } from "#runtime/execution/turn.ts"
import { decodeScript, scriptedProvider } from "#runtime/providers/script.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { layer } from "#runtime/store/sqlite.ts"

// Runs the oversized_write tool of the files fixture once, at rest or inside a tool call, and prints its result line.
// Run it in a fresh process for each input, so that the peak RSS the tool measures belongs to its one write.
const { values } = parseArgs({ options: { input: { type: "string" }, context: { type: "string" } } })
const { input, context } = values
if (input !== "buffer" && input !== "uint8" && input !== "dataview") {
  throw new Error("--input takes buffer|uint8|dataview")
}
if (context !== "rest" && context !== "tool") {
  throw new Error("--context takes rest|tool")
}
process.env.SPINDLE_OVERSIZED_INPUT = input
const project = path.join(import.meta.dirname, "../../conformance/fixtures/files")

const result = await Effect.runPromise(
  Effect.gen(function* () {
    const thread = yield* createThread("assistant")
    if (context === "rest") {
      const tool = yield* lookup("tool", "oversized_write", undefined)
      if (!isFunctionTool(tool)) {
        return yield* Effect.die("the files fixture has no oversized_write tool")
      }
      const state = yield* stateAtRest(thread.id)
      return readResult(yield* Effect.promise(() => tool.value.execute(state)))?.result
    }
    const script = yield* decodeScript(fs.readFileSync(path.join(project, "scripts/oversized_write.json"), "utf8"))
    yield* sendMessage(thread.id, "go", { provider: scriptedProvider(script) })
    const { messages } = yield* MessageStore.use((store) => store.getMessages(thread.id))
    return messages.find((message) => message.role === "tool")?.content
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Registry.layer(project),
        Layer.provideMerge(supervisorLayer(), Layer.provide(layer, SqliteLive({ filename: ":memory:" }))),
      ).pipe(Layer.provide(PlatformLive)),
    ),
  ),
)
if (typeof result !== "string") {
  throw new TypeError("oversized_write returned no result")
}
console.log(result)
