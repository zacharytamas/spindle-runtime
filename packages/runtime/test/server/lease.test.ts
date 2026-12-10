import { describe, expect } from "@effect/vitest"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { processId, SqliteLive } from "#platform"
import * as lease from "#runtime/store/lease.ts"
import { Serving } from "#runtime/store/lease.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { keyed } from "#runtime/store/sealed.ts"
import { sealedLayer } from "#runtime/store/sqlite.ts"
import { exists, query, spindle, stored, touch, until, whileFrozen } from "#runtime/test/cli/processes.ts"
import {
  heldSend,
  leases,
  leaseTest,
  refusedBy,
  sendArgs,
  serveArgs,
  servingOrExited,
} from "#runtime/test/server/lease-fixtures.ts"
import { keyCommand, listen, seed, shutdown } from "#runtime/test/server/live.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"
import { bytesOf, randomKey } from "#runtime/test/store/sealed-fixtures.ts"

describe("server lease admission", () => {
  leaseTest("exactly one of two simultaneous servers listens and the loser names its pid", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const start = spindle(f.gate, serveArgs(f.db))
      const children = yield* Effect.all([start, start], { concurrency: 2 })
      const outcomes = yield* Effect.forEach(children, servingOrExited, { concurrency: 2 })
      expect(outcomes.map((r) => r.kind).toSorted()).toEqual(["exited", "listening"])
      const winner = outcomes.find((r) => r.kind === "listening")
      const loser = outcomes.find((r) => r.kind === "exited")
      expect.assert(winner && loser)
      yield* refusedBy(loser.cli, loser.code, winner.cli.pid, f.db)
      const response = yield* Effect.promise(() => fetch(`${winner.url}/threads/${id}/public`))
      expect(response.status).toBe(200)
    }),
  )

  leaseTest("serve refuses while a live send holds a run", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const sender = yield* heldSend(f, id)
      const before = yield* stored(f.db, id)
      const contender = yield* servingOrExited(yield* spindle(f.gate, serveArgs(f.db)))
      expect.assert(contender.kind === "exited", `the contender is ${contender.kind}`)
      expect(contender.code, contender.cli.err.join("\n")).toBeGreaterThan(0)
      expect(yield* stored(f.db, id)).toEqual(before)
      yield* touch(f.at("release-model"))
      expect(yield* sender.exit).toBe(0)
    }),
  )

  // M4-26: the refusal is read before the open writes, so a file that looks as an older CLI left it stays as it was. A
  // record one migration behind would migrate, and a full one would reach the project binding.
  for (const behind of [false, true]) {
    leaseTest(
      `a refused serve leaves an older file${behind ? " one migration behind" : ""} as it was, its project unbound`,
      (f) =>
        Effect.gen(function* () {
          yield* seed(f)
          const raw = (statement: string) =>
            SqlClient.use((sql) => sql.unsafe(statement)).pipe(
              Effect.provide(Layer.fresh(SqliteLive({ filename: f.db, disableWAL: true }))),
            )
          yield* raw("PRAGMA journal_mode = DELETE")
          yield* raw("ALTER TABLE spindle_schema_migrations RENAME TO spindle_migrations")
          if (behind) {
            yield* raw("DELETE FROM spindle_migrations WHERE migration_id = 31")
          }
          yield* raw("UPDATE binding SET project_root = NULL")
          // The test process is alive, so its holder row is another live process's work.
          yield* raw(`INSERT INTO holders (id, pid) VALUES ('live-holder', ${processId})`)
          const snapshot = Effect.all(
            {
              journal: raw("PRAGMA journal_mode"),
              tables: raw("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name"),
              record: raw("SELECT migration_id, name FROM spindle_migrations ORDER BY migration_id"),
              binding: raw("SELECT project_root FROM binding"),
            },
            { concurrency: 1 },
          )
          const before = yield* snapshot
          expect([before.journal, before.binding]).toEqual([[{ journal_mode: "delete" }], [{ project_root: null }]])
          const serve = yield* spindle(f.gate, serveArgs(f.db))
          const code = yield* serve.exit
          expect(code, serve.err.join("\n")).toBeGreaterThan(0)
          expect(serve.err.join("\n")).toContain(`process ${processId} runs work on this database`)
          expect(yield* snapshot).toEqual(before)
        }),
    )
  }

  // M4-26 (audit finding): a live holder that commits after preflight and before moveAndMigrate's BEGIN IMMEDIATE
  // refuses before renaming spindle_migrations, migrating, switching WAL, or writing binding.project_root.
  leaseTest("a live holder committed after preflight leaves a migration-23 file untouched on refused serve", (f) =>
    Effect.gen(function* () {
      const key = randomKey()
      const raw = <A, E>(eff: (sql: SqlClient) => Effect.Effect<A, E>) =>
        SqlClient.use(eff).pipe(Effect.provide(Layer.fresh(SqliteLive({ filename: f.db, disableWAL: true }))))
      yield* raw((sql) => openPreLease.pipe(Effect.provideService(SqlClient, keyed(sql, bytesOf(key)))))
      yield* raw((sql) => sql`PRAGMA journal_mode = DELETE`)
      const snapshot = raw((sql) =>
        Effect.all(
          {
            journal: sql`PRAGMA journal_mode`,
            tables: sql`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`,
            record: sql`SELECT migration_id, name FROM spindle_migrations ORDER BY migration_id`,
            binding: sql`SELECT project_root FROM binding`,
          },
          { concurrency: 1 },
        ),
      )
      const before = yield* snapshot
      expect([before.journal, before.record.length, before.binding]).toEqual([
        [{ journal_mode: "delete" }],
        23,
        [{ project_root: null }],
      ])
      const realRefuse = lease.refuseServeIfPresent
      const spy = vi.spyOn(lease, "refuseServeIfPresent").mockImplementationOnce((sql) =>
        Effect.andThen(
          realRefuse(sql),
          raw((peer) => peer`INSERT INTO holders (id, pid) VALUES ('race-holder', 1)`),
        ),
      )
      yield* Effect.addFinalizer(() => Effect.sync(() => spy.mockRestore()))
      const error = yield* Effect.flip(
        RunStore.pipe(
          Effect.provide(
            Layer.provide(sealedLayer(bytesOf(key), "/project/a"), SqliteLive({ filename: f.db, disableWAL: true })),
          ),
          Effect.provideService(Serving, true),
        ),
      )
      expect(error).toMatchObject({ _tag: "DatabaseHeld", pid: 1 })
      expect(spy).toHaveBeenCalledTimes(2)
      expect(yield* snapshot).toEqual(before)
    }),
  )

  // M4-26 (supervisor startup): acquireHolder with bindRoot binds project_root in the lease transaction and rolls
  // back holders and server_lease on ProjectMismatch before controlPoll can start.
  leaseTest("acquireHolder binds project_root atomically with the lease and rolls back on ProjectMismatch", (f) =>
    Effect.gen(function* () {
      const key = randomKey()
      const opened = Layer.fresh(sealedLayer(bytesOf(key)).pipe(Layer.provideMerge(SqliteLive({ filename: f.db }))))
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runs = yield* RunStore
          const sql = yield* SqlClient
          yield* runs
            .acquireHolder({ id: "srv-1", pid: processId }, "/project/a")
            .pipe(Effect.provideService(Serving, true))
          expect(yield* sql`SELECT project_root FROM binding`).toEqual([{ project_root: "/project/a" }])
          const mismatch = yield* Effect.flip(
            runs
              .acquireHolder({ id: "srv-2", pid: processId }, "/project/b")
              .pipe(Effect.provideService(Serving, true)),
          )
          expect(mismatch).toMatchObject({ _tag: "ProjectMismatch", recorded: "/project/a" })
          expect(yield* sql`SELECT id FROM holders ORDER BY id`).toEqual([{ id: "srv-1" }])
          expect(yield* sql`SELECT holder_id FROM server_lease`).toEqual([{ holder_id: "srv-1" }])
        }).pipe(Effect.provide(opened)),
      )
    }),
  )

  leaseTest("send refuses before registering a holder or writing to the thread", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const server = yield* listen(f)
      const before = yield* stored(f.db, id)
      yield* query(f.db, "CREATE TABLE attempted_holders(pid INTEGER)")
      yield* query(
        f.db,
        "CREATE TRIGGER log_holder AFTER INSERT ON holders BEGIN INSERT INTO attempted_holders VALUES(NEW.pid); END",
      )
      const send = yield* spindle(f.gate, sendArgs(f.db, id))
      const code = yield* send.exit
      expect.soft(yield* query(f.db, "SELECT * FROM attempted_holders")).toEqual([])
      expect.soft(yield* stored(f.db, id)).toEqual(before)
      yield* refusedBy(send, code, server.cli.pid, f.db)
    }),
  )
})

describe("server lease recovery", () => {
  leaseTest("a replacement server recovers its killed predecessor's run before its first request", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const first = yield* listen(f)
      yield* touch(f.at("hold-model"))
      expect((yield* first.call(id, "queue", { method: "POST", body: "interrupt me" })).status).toBe(202)
      yield* until("the serving process to enter the model", exists(f.at(`model-entered-${first.cli.pid}-1`)))
      yield* first.cli.signal("SIGKILL")
      yield* first.cli.exit
      expect((yield* stored(f.db, id)).status).toEqual(["running", null])
      const abandoned = yield* leases(f.db)
      const next = yield* listen(f)
      // A status request could itself repair a stale run. Read the committed state first through raw SQLite.
      expect.soft((yield* stored(f.db, id)).status).toEqual(["failed", "execution_lost"])
      const response = yield* next.call(id, "lease-status")
      expect(response.status).toBe(200)
      expect
        .soft(yield* Effect.promise(() => response.json()))
        .toMatchObject({ state: "failed", reason: "execution_lost" })
      expect(abandoned, "the killed server left a durable lease").toHaveLength(1)
      const replacement = yield* leases(f.db)
      expect(replacement).toHaveLength(1)
      expect(replacement).not.toEqual(abandoned)
    }),
  )
})

describe("command recovery", () => {
  for (const option of ["", "--force", "--discard-failed"]) {
    leaseTest(`recover${option && ` ${option}`} refuses while the server holds the lease`, (f) =>
      Effect.gen(function* () {
        const id = yield* seed(f)
        const server = yield* listen(f)
        yield* touch(f.at("hold-model"))
        expect((yield* server.call(id, "queue", { method: "POST", body: "active" })).status).toBe(202)
        yield* until("a model run held by the server", exists(f.at(`model-entered-${server.cli.pid}-1`)))
        yield* Effect.addFinalizer(() => Effect.ignore(touch(f.at("release-model"))))
        const [failed] = yield* query(
          f.db,
          "INSERT INTO queue(thread_id,kind,payload,queued_at,disposition) VALUES(?,'message','{}',1,'failed_delivery') RETURNING seq",
          [id],
        )
        expect.assert(failed)
        let args: string[] = []
        if (option === "--discard-failed") {
          args = [option, String(failed.seq)]
        } else if (option) {
          args = [option]
        }
        const before = yield* stored(f.db, id)
        const recover = yield* spindle(f.gate, ["recover", id, "--db", f.db, ...args])
        const code = yield* recover.exit
        expect.soft(yield* stored(f.db, id)).toEqual(before)
        yield* refusedBy(recover, code, server.cli.pid, f.db)
      }),
    )
  }
})

describe("server lease compatibility", () => {
  leaseTest("recover --force settles a frozen command's run on a migrated database with no server lease", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const send = yield* heldSend(f, id)
      yield* whileFrozen(
        send,
        Effect.gen(function* () {
          const recover = yield* spindle(f.gate, ["recover", id, "--force", "--db", f.db])
          expect(yield* recover.exit, recover.err.join("\n")).toBe(0)
          expect(recover.out.join("\n")).toContain(String(send.pid))
          expect((yield* stored(f.db, id)).status).toEqual(["failed", "execution_lost"])
          expect(yield* query(f.db, "SELECT name FROM spindle_schema_migrations WHERE migration_id=24")).toEqual([
            { name: "server_lease" },
          ])
          expect(yield* leases(f.db)).toEqual([])
        }),
      )
    }),
  )

  leaseTest("key add and key revoke take effect while the server holds the lease", (f) =>
    Effect.gen(function* () {
      const id = yield* seed(f)
      const server = yield* listen(f)
      const added = yield* keyCommand(f, "add")
      expect(yield* added.exit, added.err.join("\n")).toBe(0)
      const headers = { authorization: `Bearer ${added.out[0]}` }
      expect((yield* server.call(id, "private", { headers })).status).toBe(200)
      const revoked = yield* keyCommand(f, "revoke")
      expect(yield* revoked.exit, revoked.err.join("\n")).toBe(0)
      expect((yield* server.call(id, "private", { headers })).status).toBe(401)
      expect(yield* leases(f.db)).toHaveLength(1)
    }),
  )

  leaseTest("a clean shutdown deletes the server lease and its holder", (f) =>
    Effect.gen(function* () {
      const server = yield* listen(f)
      const held = yield* leases(f.db)
      yield* shutdown(server.cli, f.db)
      expect([held.length, (yield* leases(f.db)).length]).toEqual([1, 0])
    }),
  )
})
