import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, FileSystem, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { sealedLayer } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { oldEnvironment, openPreM4 } from "#runtime/test/store/pre-m4-fixture.ts"
import { bytesOf, opened, randomKey, raw } from "#runtime/test/store/sealed-fixtures.ts"

// Audit fix round 1, finding 1: a v16 file whose values fill many pages, written by a pre-M4 connection that stays open
// across the cutover, so its plain text sits in the WAL as well as the main file. The pre-M4 upsert overwrote the first
// half, so the file also holds bytes of values that no row holds any more.
const markers = Array.from({ length: 384 }, () => crypto.randomUUID())
const legacyPages = Effect.gen(function* () {
  const sql = yield* SqlClient
  yield* openPreM4
  yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at) VALUES ('old','assistant','{}',0)`
  for (const [i, marker] of markers.entries()) {
    yield* oldEnvironment(sql, "old", `V${i % 256}`).write(`${marker} `.repeat(8))
  }
})
// What each name holds after the overwrites: V0 to V127 the last 128 markers, and V128 to V255 their first.
const final = Array.from({ length: 256 }, (_, i) => ({ name: `V${i}`, marker: markers[i < 128 ? i + 256 : i] ?? "" }))

// Every marker found in the main file or the WAL, read as a copy of the database would read them.
const leaked = (db: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const found: string[] = []
    for (const file of [db, `${db}-wal`]) {
      if (!(yield* fs.exists(file))) {
        continue
      }
      const bytes = new TextDecoder("latin1").decode(yield* fs.readFile(file))
      for (const marker of markers) {
        if (bytes.includes(marker)) {
          found.push(`${file.slice(db.length) || "main"} ${marker}`)
        }
      }
    }
    return found
  })

const readsBack = (db: string, key: string) =>
  Effect.gen(function* () {
    const rows = yield* ThreadStore.use((s) => s.listEnv("old")).pipe(Effect.provide(opened(db, key)))
    expect(rows).toHaveLength(256)
    for (const { name, marker } of final) {
      expect(rows.find((row) => row.name === name)?.value).toBe(`${marker} `.repeat(8))
    }
  })

describe("activation scrub", () => {
  it.effect(
    "activation leaves no legacy value in the main file or the WAL, open or closed, beside an older connection",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const key = randomKey()
          yield* Effect.gen(function* () {
            yield* legacyPages
            expect((yield* leaked(db)).length, "legacy markers before activation").toBeGreaterThan(0)
            yield* Effect.scoped(
              Effect.gen(function* () {
                yield* Layer.build(opened(db, key))
                expect(yield* leaked(db), "while the activating connection is open").toStrictEqual([])
              }),
            )
            expect(yield* leaked(db), "after the activating connection closed").toStrictEqual([])
          }).pipe(Effect.provide(SqliteLive({ filename: db })))
          expect(yield* leaked(db), "after every connection closed").toStrictEqual([])
          yield* readsBack(db, key)
        }),
      ),
  )

  // Fix round 1, item 15: a file the open creates holds no legacy bytes, so a peer's read during its first open, as when
  // two commands start on a new file, does not refuse it.
  it.effect("the first open of a new file succeeds while another connection holds a read transaction", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const key = randomKey()
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient
          yield* sql`BEGIN`
          yield* sql`SELECT count(*) FROM sqlite_schema`
          const opening = yield* Effect.result(Effect.scoped(Layer.build(opened(db, key))))
          yield* sql`COMMIT`
          expect(Result.isSuccess(opening)).toBe(true)
          expect(yield* raw(db, (s) => s<{ scrubbed: number }>`SELECT scrubbed FROM binding`)).toEqual([
            { scrubbed: 1 },
          ])
        }).pipe(Effect.provide(SqliteLive({ filename: db })))
      }),
    ),
  )
})

describe("activation scrub beside a pre-M4 opener", () => {
  // Fix round 2, item A: the open starts on an empty file, and a pre-M4 opener migrates it to version 16 just before the
  // open's first transaction. Only the migrator's run, under its write lock, can tell that the file is an upgrade, so
  // the open scrubs it although it holds no environment row. The trace counts the scrub's statements.
  it.effect(
    "a file a pre-M4 opener migrates after this open began is scrubbed with one VACUUM and one checkpoint",
    () =>
      withDatabaseFile((db) =>
        Effect.gen(function* () {
          const trace: string[] = []
          let interleaved = false
          const preM4 = openPreM4.pipe(Effect.provide(Layer.fresh(SqliteLive({ filename: db }))))
          const traced = Layer.effect(
            SqlClient,
            SqlClient.use((sql) =>
              Effect.succeed(
                new Proxy(sql, {
                  apply: (target, self, args) => {
                    if (Array.isArray(args[0])) {
                      trace.push(args[0].join("?").trim())
                    }
                    return Reflect.apply(target, self, args)
                  },
                  get: (target, name, receiver) => {
                    if (name !== "withTransaction" || interleaved) {
                      return Reflect.get(target, name, receiver)
                    }
                    interleaved = true
                    return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
                      Effect.andThen(preM4, target.withTransaction(effect))
                  },
                }),
              ),
            ),
          ).pipe(Layer.provide(SqliteLive({ filename: db, disableWAL: true })))
          yield* Effect.scoped(Layer.build(sealedLayer(bytesOf(randomKey())).pipe(Layer.provide(traced))))
          expect({
            interleaved,
            scrubbed: yield* raw(db, (sql) => sql`SELECT scrubbed FROM binding`),
            envRows: yield* raw(db, (sql) => sql`SELECT count(*) AS n FROM thread_env`),
            vacuums: trace.filter((statement) => statement === "VACUUM").length,
            checkpoints: trace.filter((statement) => statement === "PRAGMA wal_checkpoint(TRUNCATE)").length,
          }).toEqual({
            interleaved: true,
            scrubbed: [{ scrubbed: 1 }],
            envRows: [{ n: 0 }],
            vacuums: 1,
            checkpoints: 1,
          })
        }),
      ),
  )
})

describe("quality review, the switch to WAL", () => {
  // Finding 4: the switch shortens the connection's busy timeout to the time left on its deadline. A caller that
  // supplies the connection keeps its own timeout when another connection's write lock makes the switch fail.
  // Live time, because the deadline is monotonic.
  it.live("finding 4 a failed switch to WAL leaves the supplied connection's busy timeout as it was", () =>
    withDatabaseFile((db) =>
      Effect.gen(function* () {
        const connection = () => Layer.build(Layer.fresh(SqliteLive({ filename: db, disableWAL: true })))
        const supplied = yield* connection()
        const sql = Context.get(supplied, SqlClient)
        const peer = Context.get(yield* connection(), SqlClient)
        yield* sql`PRAGMA busy_timeout = 225`
        yield* peer`BEGIN IMMEDIATE`
        const open = Layer.build(sealedLayer(bytesOf(randomKey()))).pipe(Effect.provideContext(supplied))
        const failed = Result.isFailure(yield* Effect.result(Effect.scoped(open)))
        yield* peer`ROLLBACK`
        const [after] = yield* sql<{ timeout: number }>`PRAGMA busy_timeout`
        expect({ failed, timeout: after?.timeout }).toStrictEqual({ failed: true, timeout: 225 })
      }).pipe(Effect.scoped),
    ),
  )
})
