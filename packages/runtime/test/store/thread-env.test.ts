import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import * as Migrator from "effect/sql/Migrator"
import { SqlClient } from "effect/sql/SqlClient"
import { ok, project } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { SqliteLive } from "#platform"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import threadsMigration from "#runtime/store/migrations/0001_threads.ts"
import revisionsMigration from "#runtime/store/migrations/0002_revision.ts"
import claimsMigration from "#runtime/store/migrations/0003_claims.ts"
import admissionMigration from "#runtime/store/migrations/0004_message_admission.ts"
import resultPromptMigration from "#runtime/store/migrations/0005_result_prompt.ts"
import waitingSendersMigration from "#runtime/store/migrations/0006_waiting_senders.ts"
import sessionTurnsMigration from "#runtime/store/migrations/0007_session_turns.ts"
import handlerDeliveryMigration from "#runtime/store/migrations/0008_handler_delivery.ts"
import queueAgentMigration from "#runtime/store/migrations/0009_queue_agent.ts"
import { external } from "#runtime/store/model.ts"
import type { WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { claim, inMemory, storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const migrateToV9 = Migrator.make({})({
  loader: Migrator.fromRecord({
    "0001_threads": threadsMigration,
    "0002_revision": revisionsMigration,
    "0003_claims": claimsMigration,
    "0004_message_admission": admissionMigration,
    "0005_result_prompt": resultPromptMigration,
    "0006_waiting_senders": waitingSendersMigration,
    "0007_session_turns": sessionTurnsMigration,
    "0008_handler_delivery": handlerDeliveryMigration,
    "0009_queue_agent": queueAgentMigration,
  }),
})

describe("thread_env store and migration 0010", () => {
  it.effect(
    "getEnv and listEnv fence expired handles and superseded flows while allowing terminated at-rest reads",
    () =>
      Effect.gen(function* () {
        const threads = yield* ThreadStore
        const runs = yield* RunStore
        const { id } = yield* threads.createThread({ agentId: "assistant" })
        const row = yield* threads.setEnv(id, "TOKEN", "synthetic-store-token", "secret", external)
        yield* runs.claimDirect(id, claim)
        const rest = { kind: "handle", flowId: null, expired: () => false, terminated: null } as const
        const refused: [WriteOrigin, string][] = [
          [{ ...rest, flowId: claim.flowId, expired: () => true }, "HandleExpired"],
          [{ kind: "flow", flowId: "previous-flow" }, "FlowEnded"],
        ]
        for (const [origin, expected] of refused) {
          expect((yield* Effect.flip(threads.getEnv(id, "TOKEN", origin)))._tag).toBe(expected)
          expect((yield* Effect.flip(threads.listEnv(id, origin)))._tag).toBe(expected)
        }
        yield* runs.terminate(id, external)
        expect(yield* threads.getEnv(id, "TOKEN", rest)).toStrictEqual(row)
        expect(yield* threads.listEnv(id, rest)).toStrictEqual([row])
      }).pipe(Effect.provide(inMemory)),
  )

  // Follow-up M4-15: listEnv takes the primary key's order, the names' UTF-8 bytes, so a name with a NUL byte sorts
  // among the others rather than after them as the blob its read column makes it.
  it.effect("listEnv lists names in byte order, a name with a NUL byte among them", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const { id } = yield* threads.createThread({ agentId: "assistant" })
      for (const name of ["B", "A\u0000Z", "AB", "A", "�", "\u{1F600}", "a"]) {
        yield* threads.setEnv(id, name, "value", "text", external)
      }
      const names = (yield* threads.listEnv(id)).map((row) => row.name)
      expect(names).toEqual(["A", "A\u0000Z", "AB", "B", "a", "�", "\u{1F600}"])
    }).pipe(Effect.provide(inMemory)),
  )

  it.effect(
    "migration 0010 creates thread_env (STRICT, WITHOUT ROWID, type CHECK, threads FK) cleanly on upgrade from v9",
    () =>
      withDatabaseFile((filename) =>
        Effect.gen(function* () {
          const threadId = "t-upgrade-0010"
          yield* Effect.gen(function* () {
            const sql = yield* SqlClient
            yield* sql`PRAGMA foreign_keys = ON`
            yield* migrateToV9
            yield* sql`INSERT INTO threads (id, agent_id, arguments, created_at, run_since)
              VALUES (${threadId}, 'assistant', '{}', 1000, 1000)`
            yield* sql`INSERT INTO kv (thread_id, key, value) VALUES (${threadId}, 'existing_kv', '"kept"')`
          }).pipe(Effect.provide(SqliteLive({ filename })))

          yield* Effect.gen(function* () {
            const sql = yield* SqlClient
            const store = yield* ThreadStore

            // Existing v9 thread and kv rows remain intact.
            expect((yield* store.getThread(threadId)).agentId).toBe("assistant")
            expect(yield* store.getValue(threadId, "existing_kv")).toBe("kept")

            // Verify table definition includes STRICT, WITHOUT ROWID, and the expected columns and PK.
            const [table] = yield* sql<{ sql: string }>`
              SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'thread_env'`
            expect(table?.sql).toBeDefined()
            expect(table?.sql).toMatch(/STRICT/iu)
            expect(table?.sql).toMatch(/WITHOUT ROWID/iu)

            const columns = yield* sql<{ name: string; type: string; notnull: number; pk: number }>`
              PRAGMA table_info(thread_env)`
            expect(columns.map((c) => [c.name, c.type, c.notnull, c.pk])).toStrictEqual([
              ["thread_id", "TEXT", 1, 1],
              ["name", "TEXT", 1, 2],
              ["sealed", "TEXT", 1, 0],
              ["type", "TEXT", 1, 0],
              ["transfer", "INTEGER", 1, 0],
              ["origin", "TEXT", 0, 0],
            ])

            // Valid inserts for both 'text' and 'secret' succeed.
            yield* sql`INSERT INTO thread_env (thread_id, name, sealed, type)
              VALUES (${threadId}, 'MODE', 'staging', 'text'), (${threadId}, 'TOKEN', 'sec-value-1234', 'secret')`

            // CHECK constraint rejects types other than 'text' and 'secret'.
            for (const badType of ["plain", "SECRET", "TEXT", ""]) {
              const checkError = yield* Effect.flip(
                sql`INSERT INTO thread_env (thread_id, name, sealed, type)
                  VALUES (${threadId}, ${`BAD_${badType}`}, 'v', ${badType})`,
              )
              expect(checkError._tag).toBe("SqlError")
            }

            // Foreign key rejects a thread_id that does not exist in threads(id).
            const fkError = yield* Effect.flip(
              sql`INSERT INTO thread_env (thread_id, name, sealed, type)
                VALUES ('missing-thread', 'TOKEN', 'v', 'secret')`,
            )
            expect(fkError._tag).toBe("SqlError")
          }).pipe(Effect.provide(storeAt(filename)))
        }),
      ),
  )

  it.effect(
    "rules 1, 8, 21: thread_env persists across database reopen with NUL bytes, surrogate normalization, and kv isolation",
    () =>
      withDatabaseFile((filename) =>
        Effect.gen(function* () {
          const nulValue = "before\u0000middle\u0000after"
          const bomNulValue = "\uFEFFleading\u0000bom"
          const loneSurrogateValue = "head\uD800mid\uDC00tail"
          const emojiValue = "emoji-\uD83D\uDE00-ok"
          const runtimeFor = (provider: ScriptedProvider, tools: Record<string, ReturnType<typeof defineTool>> = {}) =>
            Layer.merge(
              registryOf(project({ provider, tools })),
              Layer.provideMerge(supervisorLayer(), storeAt(filename)),
            )

          // Session 1: write thread_env rows and a same-named kv entry, then close the DB layer.
          const threadId = yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            const state = yield* stateAtRest(thread.id)
            yield* Effect.promise(async () => {
              await state.setValue("SHARED", "from-kv")
              await state.setEnv("SHARED", "from-thread-env", { type: "text" })
              await state.setEnv("PERSISTED_SECRET", "persisted-secret-8899")
              await state.setEnv("NUL_VAL", nulValue, { type: "text" })
              await state.setEnv("BOM_NUL", bomNulValue, { type: "text" })
              await state.setEnv("LONE_SURR", loneSurrogateValue, { type: "text" })
              await state.setEnv("EMOJI_VAL", emojiValue, { type: "text" })
            })
            return thread.id
          }).pipe(Effect.provide(runtimeFor(new ScriptedProvider([]))))

          // Session 2 (fresh SQLite connection / simulated restart): verify rows, types, bytes, and kv separation.
          let fromTool: Record<string, unknown> = {}
          const probe = defineTool({
            description: "Read persisted thread_env and kv after reopen",
            execute: async (state: ThreadState) => {
              fromTool = {
                sharedEnv: await state.env("SHARED"),
                sharedEnvType: await state.envType("SHARED"),
                sharedKv: await state.getValue("SHARED"),
                secret: await state.env("PERSISTED_SECRET"),
                secretType: await state.envType("PERSISTED_SECRET"),
                nul: await state.env("NUL_VAL"),
                bomNul: await state.env("BOM_NUL"),
                loneSurr: await state.env("LONE_SURR"),
                emoji: await state.env("EMOJI_VAL"),
              }
              return ok("probed")
            },
          })
          const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
          yield* Effect.gen(function* () {
            const rest = yield* stateAtRest(threadId)
            expect(yield* Effect.promise(() => rest.env("NUL_VAL"))).toBe(nulValue)
            expect(yield* Effect.promise(() => rest.env("BOM_NUL"))).toBe(bomNulValue)
            expect(yield* Effect.promise(() => rest.env("LONE_SURR"))).toBe("head\uFFFDmid\uFFFDtail")
            expect(yield* Effect.promise(() => rest.env("EMOJI_VAL"))).toBe(emojiValue)
            expect(yield* Effect.promise(() => rest.envType("SHARED"))).toBe("text")
            expect(yield* Effect.promise(() => rest.envType("PERSISTED_SECRET"))).toBe("secret")
            expect(yield* Effect.promise(() => rest.getValue("SHARED"))).toBe("from-kv")

            yield* sendMessage(threadId, "check after restart")
          }).pipe(Effect.provide(runtimeFor(provider, { probe })))

          expect(fromTool).toStrictEqual({
            sharedEnv: "from-thread-env",
            sharedEnvType: "text",
            sharedKv: "from-kv",
            secret: "persisted-secret-8899",
            secretType: "secret",
            nul: nulValue,
            bomNul: bomNulValue,
            loneSurr: "head\uFFFDmid\uFFFDtail",
            emoji: emojiValue,
          })
        }),
      ),
  )
})
