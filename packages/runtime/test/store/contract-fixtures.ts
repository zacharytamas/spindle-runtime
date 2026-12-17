import { Effect, FileSystem, Layer } from "effect"
import { PlatformLive, SqliteLive } from "#platform"
import { settingsStores } from "#runtime/scripts/store-fixtures.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { NewMessage } from "#runtime/store/model.ts"

// Effect.provide reuses a layer that an enclosing provide already built, so a nested store would share its connection.
// The SqlClient beside the stores is for tests that seed and inspect rows. The CLI's callers never hold it. A file takes
// the suite's key, as the commands and probes a test starts on it do (design note rule 33).
export const storeAt = (filename: string) =>
  Layer.fresh(settingsStores(filename).pipe(Layer.provideMerge(SqliteLive({ filename }))))

export const claim = { holder: "fixture", flowId: "fixture-flow" }

export const inMemory = storeAt(":memory:")

export const storedMessages = (threadId: string) =>
  MessageStore.use((store) => store.getMessages(threadId, { order: "asc", includeSilent: true }))

export const withDatabaseFile = <A, E, R>(use: (filename: string) => Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "spindle-store-" })
    return yield* use(`${dir}/spindle.db`)
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

export const user = (content: string, extra: Partial<NewMessage> = {}): NewMessage => ({
  role: "user",
  content,
  ...extra,
})

export const toolCalls = (...ids: string[]) =>
  JSON.stringify(ids.map((id) => ({ id, type: "function", function: { name: "lookup", arguments: "{}" } })))
