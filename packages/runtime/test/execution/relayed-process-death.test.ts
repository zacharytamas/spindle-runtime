import { expect, it } from "@effect/vitest"
import { Effect, Fiber, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import { sendMessage } from "#runtime/execution/trigger.ts"
import { conformanceModules } from "#runtime/test/cli/chat-process.ts"
import { query, setupWithPrefix, spindle, until } from "#runtime/test/cli/processes.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

it.live(
  "C31: process death loses the direct run and recovery preserves its parked session",
  () =>
    Effect.gen(function* () {
      const env = yield* setupWithPrefix("spindle-relayed-crash-")
      const fs = yield* FileSystem.FileSystem
      const dir = env.at("project")
      yield* fs.symlink(conformanceModules, env.at("node_modules"))
      for (const section of ["agents", "handlers", "tools"]) {
        yield* fs.makeDirectory(`${dir}/agents/${section}`, { recursive: true })
      }
      for (const name of ["assistant", "asker"]) {
        yield* fs.writeFileString(
          `${dir}/agents/agents/${name}.ts`,
          `export default {name:"${name}",sideA:{handler:"delegate"},sideB:{human:true}}`,
        )
      }
      yield* fs.writeFileString(
        `${dir}/agents/handlers/delegate.ts`,
        `import {defineHandler} from "@standardagents/spec"
  export default defineHandler({execute:async state=>{
    const child=await state.getChildThread(state.children[0].reference)
    try { await child.invokeTool("close_and_wait",{}) }
    catch(error) { await state.setValue("refusal",String(error)) }
  }})`,
      )
      yield* fs.writeFileString(
        `${dir}/agents/tools/close_and_wait.ts`,
        `export default {description:"Accept the close and wait for the process to die",execute:async state=>{
    await state.stopSession()
    await state.setValue("accepted",1+(await state.getValue("accepted")??0))
    await new Promise(()=>{})
  }}`,
      )
      const { id, ref, session } = yield* Effect.gen(function* () {
        const { id, ref } = yield* family
        yield* sendMessage(ref, "park")
        return { id, ref, session: (yield* row(ref))?.session_id }
      }).pipe(Effect.provide(makeLayer(treeSetup().setup, { filename: env.db })))
      expect(session).toStrictEqual(expect.any(String))
      const owner = yield* spindle(env.gate, ["send", id, "-m", "close", "--dir", dir, "--db", env.db])
      const exit = yield* Effect.forkScoped(owner.exit)
      const marks = () => query(env.db, "SELECT key,value FROM kv WHERE key IN ('accepted','refusal')")
      try {
        yield* until(
          "durable close acceptance or an early caller exit",
          Effect.gen(function* () {
            return (yield* marks()).length > 0 || !!exit.pollUnsafe()
          }),
        )
        expect(yield* marks(), owner.err.join("\n")).toEqual([{ key: "accepted", value: "1" }])
      } finally {
        yield* owner.signal("SIGKILL")
      }
      yield* Fiber.join(exit)
      const peer = yield* spindle(env.gate, ["recover", ref, "--db", env.db])
      expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
      expect(
        yield* query(env.db, "SELECT flow_id,run_state,run_reason,session_id FROM threads WHERE id=?", [ref]),
      ).toEqual([{ flow_id: null, run_state: "failed", run_reason: "execution_lost", session_id: session }])
      expect(yield* marks()).toEqual([{ key: "accepted", value: "1" }])
    }).pipe(Effect.provide(PlatformLive)),
  20_000,
)
