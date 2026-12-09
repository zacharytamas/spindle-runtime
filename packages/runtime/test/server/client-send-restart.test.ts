import { describe, expect } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqliteLive } from "#platform"
import { keyed } from "#runtime/store/sealed.ts"
import { exists, query, touch, until } from "#runtime/test/cli/processes.ts"
import { receipt } from "#runtime/test/server/client-send-fixtures.ts"
import { writeBody } from "#runtime/test/server/client-write-fixtures.ts"
import { atGate, leaseTest } from "#runtime/test/server/lease-fixtures.ts"
import { keyCommand, listen, seed, shutdown } from "#runtime/test/server/live.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"
import { suiteEnv } from "#runtime/test/store/env-rows.ts"
import { openPreLease } from "#runtime/test/store/pre-lease-fixture.ts"
import { bytesOf } from "#runtime/test/store/sealed-fixtures.ts"

const history = (db: string, id: string) =>
  query(db, "SELECT id, role, content FROM messages WHERE thread_id=? ORDER BY seq", [id])

describe("durable client sends", () => {
  for (const role of ["user", "assistant", "system"] as const) {
    leaseTest(`acknowledges a pending ${role} send and drains it under the same id after server restart`, (files) =>
      Effect.gen(function* () {
        const thread = yield* seed(files)
        const key = yield* keyCommand(files, "add")
        expect(yield* key.exit, key.err.join("\n")).toBe(0)
        expect.assert(key.out[0])
        const headers = { authorization: `Bearer ${key.out[0]}` }
        const server = yield* listen(files)
        yield* touch(files.at("hold-model"))
        yield* Effect.addFinalizer(() => Effect.ignore(touch(files.at("release-model"))))
        expect((yield* server.call(thread, "queue", { method: "POST", body: "park the model" })).status).toBe(202)
        yield* atGate(server.cli, files.at(`model-entered-${server.cli.pid}-1`))
        yield* query(files.db, "UPDATE threads SET work_held=1 WHERE id=?", [thread])
        const content = `durable ${role}`
        const id = yield* receipt(yield* server.call(thread, "messages", writeBody("POST", { role, content }, headers)))
        expect(yield* query(files.db, "SELECT message_id,wake FROM queue WHERE thread_id=?", [thread])).toEqual([
          { message_id: id, wake: 1 },
        ])
        expect(yield* query(files.db, "SELECT work_held FROM threads WHERE id=?", [thread])).toEqual([{ work_held: 0 }])
        expect((yield* history(files.db, thread)).map((m) => m.id)).not.toContain(id)
        yield* server.cli.signal("SIGKILL")
        expect(yield* server.cli.exit).toBe(-1)
        yield* touch(files.at("release-model"))
        const next = yield* listen(files)
        yield* until(
          "the cold worker to persist the accepted message",
          Effect.map(history(files.db, thread), (rows) => rows.find((m) => m.id === id) !== undefined),
        )
        if (role !== "assistant") {
          yield* until(
            "the recovered message to start a model turn",
            exists(files.at(`request-${next.cli.pid}-1.json`)),
          )
        }
        yield* shutdown(next.cli, files.db)
        expect((yield* history(files.db, thread)).filter((m) => m.content === content)).toEqual([{ id, role, content }])
        expect(yield* query(files.db, "SELECT seq FROM queue WHERE thread_id=?", [thread])).toEqual([])
      }),
    )
  }
})

describe("client send migration", () => {
  leaseTest(
    "drains a migrated user message with a null reservation and refuses an unreserved system message",
    (files) =>
      Effect.gen(function* () {
        const id = crypto.randomUUID()
        yield* Effect.gen(function* () {
          const sql = yield* SqlClient
          keyed(sql, bytesOf(suiteEnv.SPINDLE_ENCRYPTION_KEY))
          yield* openPreLease
          yield* sql`INSERT INTO threads(id, agent_id, arguments, created_at) VALUES (${id},'assistant','{}',0)`
          yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
          VALUES (${id},'message','{"role":"system","content":"unreserved system"}',0,1),
                 (${id},'message','{"role":"user","content":"legacy"}',1,1)`
        }).pipe(Effect.provide(SqliteLive({ filename: files.db })))
        const rows = yield* SqlClient.use((sql) => sql`SELECT * FROM queue WHERE thread_id=${id}`).pipe(
          Effect.provide(storeAt(files.db)),
        )
        expect(rows).toHaveLength(2)
        for (const row of rows) expect.soft(row).toHaveProperty("message_id", null)
        expect
          .soft(
            yield* query(
              files.db,
              `SELECT il."unique" AS uniq, il.partial, col.name
        FROM pragma_index_list('queue') il JOIN pragma_index_info(il.name) col WHERE il.name='queue_message_id'`,
            ),
          )
          .toEqual([{ uniq: 1, partial: 1, name: "message_id" }])
        expect
          .soft(yield* query(files.db, "SELECT name FROM spindle_schema_migrations WHERE migration_id=28"))
          .toEqual([{ name: "client_send" }])
        const server = yield* listen(files)
        yield* until(
          "a model reply to the migrated message",
          Effect.map(
            history(files.db, id),
            (rows) => rows.find((m) => m.role === "assistant" && m.content === "ack: legacy") !== undefined,
          ),
        )
        yield* shutdown(server.cli, files.db)
        expect((yield* history(files.db, id)).filter((m) => m.content === "legacy")).toMatchObject([{ role: "user" }])
        expect((yield* history(files.db, id)).map((m) => m.content)).not.toContain("unreserved system")
        expect(
          yield* query(
            files.db,
            "SELECT disposition,json_extract(payload,'$.role') AS role FROM queue WHERE thread_id=?",
            [id],
          ),
        ).toEqual([{ disposition: "failed_delivery", role: "system" }])
      }),
  )
})
