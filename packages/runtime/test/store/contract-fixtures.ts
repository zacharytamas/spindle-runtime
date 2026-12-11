import { Context, Effect, FileSystem, Layer } from "effect"
import { SqlClient, TransactionConnection } from "effect/sql/SqlClient"
import { PlatformLive, SqliteLive } from "#platform"
import { settingsStores } from "#runtime/scripts/store-fixtures.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import type { NewMessage } from "#runtime/store/model.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SkillStore } from "#runtime/store/SkillStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Effect.provide reuses a layer that an enclosing provide already built, so a nested store would share its connection.
// The SqlClient beside the stores is for tests that seed and inspect rows. The CLI's callers never hold it. A file takes
// the suite's key, as the commands and probes a test starts on it do (design note rule 33).
export const storeAt = (filename: string) =>
  Layer.fresh(settingsStores(filename).pipe(Layer.provideMerge(SqliteLive({ filename }))))

// Audit fix round 1, P1: `openDatabase` gives the CLI the five stores and keeps their client inside them. A test of
// that wiring still seeds and inspects rows through the client, so this view exposes it under a transaction identity
// that no store transaction sets. Code that looks for a store transaction through the client finds none, as in the CLI.
const unseen = TransactionConnection(-1)
export const asOpened = <E, R>(stores: Layer.Layer<Stores | SqlClient, E, R>) =>
  Layer.effectContext(
    Effect.map(Layer.build(stores), (context) => {
      const sql = Context.get(context, SqlClient)
      const blind = new Proxy(sql, {
        get: (target, key, receiver) => (key === "transactionService" ? unseen : Reflect.get(target, key, receiver)),
      })
      return Context.pick(
        ThreadStore,
        MessageStore,
        RunStore,
        FileStore,
        SubagentStore,
        ModelCallStore,
        SkillStore,
      )(context).pipe(Context.add(SqlClient, blind))
    }),
  )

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
