// A separate OS process opens the same database using its own SQLite driver and configuration snapshot.
import { Console, Effect, FileSystem, Result, Stdio } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive, platformName, runMain } from "#platform"
import { openDatabase } from "#runtime/cli/shared.ts"
import { takeSnapshot } from "#runtime/execution/config-snapshot.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const memoryBinding = () =>
  SqlClient.use((sql) =>
    Effect.gen(function* () {
      const tables = yield* sql`SELECT name FROM sqlite_schema WHERE name='binding'`
      if (!tables.length) return "unbound"
      const [row] = yield* sql<{ key_id: string }>`SELECT key_id FROM binding`
      return row?.key_id
    }),
  ).pipe(Effect.provide(storeAt(":memory:")))

Effect.gen(function* () {
  const [action, db = "", id = "", slot = ""] = yield* (yield* Stdio.Stdio).args
  if (action === "memory") {
    const first = yield* memoryBinding()
    const second = yield* memoryBinding()
    return yield* Console.log(JSON.stringify({ runtime: platformName, first, second }))
  }
  const snapshot = yield* takeSnapshot([])
  if (action === "race") {
    const fs = yield* FileSystem.FileSystem
    yield* fs.writeFileString(`${db}.ready-${slot}`, "")
    while (!(yield* fs.exists(`${db}.go`))) yield* Effect.sleep("5 millis")
  }
  const result = yield* Effect.result(
    Effect.gen(function* () {
      const store = yield* ThreadStore
      const row = yield* store.getEnv(id, "TOKEN")
      if (action === "exchange") yield* store.setEnv(id, "TOKEN", "from peer", "secret", external)
      return row?.value
    }).pipe(Effect.provide(openDatabase(db, snapshot.settings))),
  )
  yield* Console.log(
    JSON.stringify(
      Result.isFailure(result)
        ? { runtime: platformName, error: result.failure._tag, message: result.failure.message }
        : { runtime: platformName, value: result.success },
    ),
  )
}).pipe(Effect.provide(PlatformLive), runMain)
