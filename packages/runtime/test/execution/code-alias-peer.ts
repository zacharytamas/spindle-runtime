import { Console, Effect, FileSystem } from "effect"
import { PlatformLive } from "#platform"
import { withCodeState } from "#runtime/test/execution/code-fixtures.ts"

await Effect.runPromise(
  Effect.gen(function* () {
    const source = yield* (yield* FileSystem.FileSystem).readFileString("consumer.ts")
    const result = yield* withCodeState(async (state) => {
      const modules = { "./local.ts": "export default 23" }
      const missing = await state.runCode(source, { modules })
      const supplied = await state.runCode(source, { modules, imports: { "host-only": { default: 42 } } })
      return [missing.status, missing.error?.specifier, supplied.status, supplied.result]
    })
    yield* Console.log(JSON.stringify(result))
  }).pipe(Effect.provide(PlatformLive)),
)
