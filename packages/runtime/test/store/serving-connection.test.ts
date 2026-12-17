import { describe, expect, it } from "@effect/vitest"
import { Effect, Exit, Fiber, FileSystem, Latch, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { PlatformLive } from "#platform"
import { openKeyedDatabase } from "#runtime/cli/shared.ts"
import { inStoreTransaction, marked } from "#runtime/store/database.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"
import { randomKey, settings } from "#runtime/test/store/sealed-fixtures.ts"

// M5-1 question 4. Client API rule 33 keeps TEMP objects on the serving connection, which lose their contents if the
// connection is ever reopened. Each way a transaction can end must leave the connection that serve opened in place.
describe("the serving connection", () => {
  it.effect("marks transactions through both client views and clears the mark for afterCommit", () =>
    Effect.gen(function* () {
      const sql = marked(yield* SqlClient)
      for (const client of [sql, sql.safe]) {
        const marks: boolean[] = []
        const read = Effect.map(inStoreTransaction, (inside) => {
          marks.push(inside)
        })
        yield* client.withTransaction(
          Effect.gen(function* () {
            yield* read
            yield* client.withTransaction(client.afterCommit(read))
            yield* read
          }),
        )
        expect(marks).toStrictEqual([true, true, false])
      }
    }).pipe(Effect.provide(inMemory)),
  )

  it.live(
    "keeps the TEMP objects made at startup, whose trigger sees the stores' writes, through every way a transaction ends",
    () =>
      Effect.gen(function* () {
        const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
        // The layers serve builds through registryDatabase, which resolves the root and the settings first.
        const stores = yield* Layer.build(openKeyedDatabase(`${dir}/serve.db`, settings(randomKey()), dir))
        return yield* Effect.gen(function* () {
          // Every store holds this connection through marked, so these transactions take the stores' path.
          const sql = marked(yield* SqlClient)
          yield* sql`CREATE TEMP TABLE marks (id INTEGER PRIMARY KEY, label TEXT NOT NULL)`
          yield* sql`CREATE TEMP TABLE parents (id INTEGER PRIMARY KEY)`
          yield* sql`CREATE TEMP TABLE children (parent INTEGER REFERENCES parents (id) DEFERRABLE INITIALLY DEFERRED)`
          const mark = (label: string) => sql`INSERT INTO marks (label) VALUES (${label})`
          // Rule 33's capture: a TEMP trigger sees a store's write only if the store writes on this connection.
          yield* sql`CREATE TEMP TRIGGER created AFTER INSERT ON main.threads BEGIN
            INSERT INTO marks (label) VALUES ('thread ' || NEW.id);
          END`
          const createThread = ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))

          yield* sql.withTransaction(mark("committed"))
          const { id } = yield* createThread
          const failedStatement = sql.withTransaction(
            Effect.andThen(mark("failed statement"), sql`SELECT * FROM absent`),
          )
          expect(Exit.isFailure(yield* Effect.exit(failedStatement))).toBe(true)
          // A deferred foreign key fails the COMMIT itself, after the body ran, and the driver then rolls back.
          let bodyRan = false
          const failedCommit = sql.withTransaction(
            mark("failed commit").pipe(
              Effect.andThen(sql`INSERT INTO children VALUES (1)`),
              Effect.andThen(Effect.sync(() => (bodyRan = true))),
            ),
          )
          expect(Exit.isFailure(yield* Effect.exit(failedCommit))).toBe(true)
          expect(bodyRan).toBe(true)
          const rolledBack = sql.withTransaction(Effect.andThen(mark("rolled back"), Effect.fail("refused")))
          expect(yield* Effect.exit(rolledBack)).toEqual(Exit.fail("refused"))
          const inside = yield* Latch.make()
          const interrupted = yield* Effect.forkChild(
            sql.withTransaction(mark("interrupted").pipe(Effect.andThen(inside.open), Effect.andThen(Effect.never))),
          )
          yield* inside.await
          yield* Fiber.interrupt(interrupted)

          const last = yield* createThread
          expect(yield* sql`SELECT label FROM marks ORDER BY id`).toEqual([
            { label: "committed" },
            { label: `thread ${id}` },
            { label: `thread ${last.id}` },
          ])
          expect(yield* sql`SELECT name FROM sqlite_temp_schema WHERE type = 'table' ORDER BY name`).toEqual([
            { name: "children" },
            { name: "marks" },
            { name: "parents" },
          ])
          expect(yield* ThreadStore.use((store) => store.getThread(id))).toMatchObject({ id })
        }).pipe(Effect.provideContext(stores))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
  )
})
