import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Effect, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { PlatformLive, SqliteLive } from "#platform"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import type { Chain } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { probe, queueFixtureArgs, spawn } from "#runtime/test/cli/processes.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storeAt, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

it.effect("C44: a message query spanning two snapshots never supplies the expired snapshot's message", () =>
  withDatabaseFile((filename) => {
    const atQuery = gate()
    const proceed = gate()
    const stores = Layer.effect(
      MessageStore,
      Effect.gen(function* stores() {
        const messages = yield* MessageStore
        return {
          ...messages,
          getMessages: (...args: Parameters<typeof messages.getMessages>) =>
            Effect.gen(function* getMessages() {
              atQuery.release()
              yield* Effect.promise(() => proceed.opened)
              return yield* messages.getMessages(...args)
            }),
        }
      })
    ).pipe(Layer.provideMerge(storeAt(filename)))
    return Effect.gen(function* () {
      const target = yield* ThreadStore.use((s) => s.createThread({ agentId: "asker" }))
      const supervisor = yield* ThreadSupervisor
      const origin = { kind: "handle", flowId: null, terminated: null, expired: () => false } as const
      const chain: Chain = [{ threadId: target.id, origin, guards: "insert" }]
      const { state } = yield* atRest(target, supervisor.control(target.id), { learn: false, chain })
      const sql = yield* SqlClient
      // A single fixture bit publishes termination and the new message atomically to this reader.
      yield* sql`CREATE TABLE snapshot (ended INTEGER NOT NULL)`
      yield* sql`INSERT INTO snapshot VALUES (0)`
      yield* sql`CREATE TEMP TABLE ended_threads AS SELECT * FROM main.threads`
      yield* sql`UPDATE ended_threads SET terminated_at=1 WHERE id=${target.id}`
      yield* sql`CREATE TEMP VIEW threads AS
        SELECT * FROM main.threads WHERE (SELECT ended FROM snapshot)=0
        UNION ALL SELECT * FROM ended_threads WHERE (SELECT ended FROM snapshot)=1`
      yield* sql`CREATE TEMP TABLE new_messages AS SELECT * FROM main.messages WHERE 0`
      yield* sql`INSERT INTO new_messages (thread_id,id,seq,role,content,metadata,created_at,depth,silent)
        VALUES (${target.id},'later-message',1,'user','synthetic message','{}',1,0,0)`
      yield* sql`CREATE TEMP VIEW messages AS SELECT * FROM new_messages WHERE (SELECT ended FROM snapshot)=1`

      let ids: string[] = []
      const query = attempt(async () => {
        ids = (await state.getMessages()).messages.map((m) => m.id)
      })
      try {
        yield* Effect.promise(() => reached(atQuery, query, "message query after admission"))
        yield* SqlClient.use((peer) =>
          Effect.gen(function* () {
            yield* peer`PRAGMA busy_timeout=0`
            const change = yield* Effect.result(peer`UPDATE snapshot SET ended=1`)
            // A transaction holding the write lock serializes the change after the read.
            if (Result.isFailure(change)) {
              expect(change.failure.reason._tag).toBe("LockTimeoutError")
            }
          })
        ).pipe(Effect.provide(SqliteLive({ filename })))
      } finally {
        proceed.release()
      }
      const outcome = yield* Effect.promise(() => query)
      expect(["done", "HandleExpired"]).toContain(outcome)
      expect(ids).toStrictEqual([])
    }).pipe(Effect.provide(makeLayer(treeSetup().setup, { stores })))
  })
)

for (const peer of ["second store", "second process"] as const) {
  it.effect(`C44: a state read honors its guard's termination by a ${peer}`, () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const guard = yield* ThreadStore.use((s) => s.createThread({ agentId: "asker" }))
        const runs = yield* RunStore
        const link = { kind: "handle", terminated: null, flowId: null, expired: () => false } as const
        const chain: Chain = [{ threadId: guard.id, origin: link, guards: "insert" }]
        const origin = { ...link, chain }
        // An isolated target-code state reads an empty fixture. The peer only owns the
        // idle guard record, whose lifetime the read must honor independently of polling.
        const target = yield* ThreadStore.use((s) => s.createThread({ agentId: "asker" }))
        const supervisor = yield* ThreadSupervisor
        const { state } = yield* atRest(target, supervisor.control(target.id), { learn: false, chain })
        expect(yield* runs.readGate(guard.id, origin)).toMatchObject({ terminated: null })
        expect(yield* Effect.promise(() => state.getValue("empty fixture"))).toBeNull()
        if (peer === "second store") {
          yield* RunStore.use((other) => other.terminate(guard.id, external)).pipe(Effect.provide(storeAt(filename)))
        } else {
          const child = yield* spawn(filename.slice(0, filename.lastIndexOf("/")), probe, [
            "terminate",
            "--thread",
            guard.id,
            "--db",
            filename,
            ...queueFixtureArgs,
          ]).pipe(Effect.provide(PlatformLive))
          expect(yield* child.exit, child.err.join("\n")).toBe(0)
        }
        const current = yield* ThreadStore.use((s) => s.getThread(guard.id))
        expect(current.terminated).toStrictEqual(expect.any(Number))
        const verdict = yield* Effect.result(runs.readGate(guard.id, origin))
        expect(verdict).toMatchObject({ _tag: "Failure", failure: { _tag: "HandleExpired" } })
        expect(yield* Effect.promise(() => attempt(() => state.getValue("empty fixture")))).toBe("HandleExpired")
      }).pipe(Effect.provide(makeLayer(treeSetup().setup, { filename })))
    )
  )
}

for (const member of ["getMessages", "next file chunk", "direct getValue"] as const) {
  it.effect(
    `${member === "next file chunk" ? "control " : ""}C44: ${member} respects a store snapshot that reports the call expired`,
    () => {
      const ready = gate()
      const read = gate()
      const finished = gate()
      const restore = gate()
      let outcome: string | undefined
      let sawFixture = false
      const checkNext = async (operation: () => Promise<unknown>) => {
        ready.release()
        await read.opened
        outcome = await attempt(operation)
        finished.release()
        await restore.opened
      }
      const hook = defineHook({
        id: "observe",
        hook: "before_create_message",
        execute: async (state, draft) => {
          if (member === "next file chunk") {
            const stream = await state.readFileStream("/fixture")
            expect.assert(stream)
            const chunks = stream[Symbol.asyncIterator]()
            try {
              await expect(chunks.next()).resolves.toMatchObject({ done: false, value: { index: 0, isLast: false } })
              await checkNext(async () => {
                const chunk = await chunks.next()
                sawFixture = !chunk.done && chunk.value.index === 1
              })
            } finally {
              await chunks.return?.()
            }
          } else {
            expect((await state.getMessages()).messages).toStrictEqual([])
            await checkNext(async () => {
              const { messages } = await state.getMessages()
              sawFixture = messages.some((message) => message.id === "fixture-message")
            })
          }
          return draft
        },
      })
      const readValue = defineTool({
        description: "Check two successive reads",
        execute: async (state) => {
          await expect(state.getValue("version")).resolves.toBeNull()
          await checkNext(async () => {
            sawFixture = (await state.getValue("version")) === "fixture-version"
          })
          return ok("checked")
        },
      })
      const relay = defineTool({
        description: "Run the check on the child",
        execute: async (state: ThreadState) => (await firstChild(state)).invokeTool("readValue", {}),
      })
      const { setup } = treeSetup({}, { hooks: [hook], tools: { relay, readValue } })
      return Effect.gen(function* () {
        const { id, ref, root, own, live } = yield* family
        const sql = yield* SqlClient
        if (member === "next file chunk") {
          yield* Effect.promise(() =>
            own.writeFile("/fixture", new ArrayBuffer(1024 * 1024 + 1), "application/octet-stream")
          )
        }
        const operation = attempt(() =>
          member === "direct getValue"
            ? root.invokeTool("relay", {})
            : live.injectMessage({ role: "user", content: "public" })
        )
        try {
          yield* Effect.promise(() => reached(ready, operation, "first successful read"))
          // A private snapshot supplies the changed liveness and data together. Both workers
          // remain live, and both a transaction and a post-read fence see the same fixture.
          yield* sql`CREATE TEMP TABLE threads AS SELECT * FROM main.threads`
          try {
            const changed =
              member === "direct getValue"
                ? yield* sql`UPDATE temp.threads SET flow_id='fixture-successor' WHERE id=${id} AND flow_id IS NOT NULL RETURNING id`
                : yield* sql`UPDATE temp.threads SET terminated_at=1 WHERE id=${ref} AND terminated_at IS NULL RETURNING id`
            expect(changed).toHaveLength(1)
            if (member === "getMessages") {
              yield* sql`CREATE TEMP TABLE messages AS SELECT * FROM main.messages WHERE 0`
              yield* sql`INSERT INTO temp.messages (thread_id,id,seq,role,content,metadata,created_at,depth,silent)
                VALUES (${ref},'fixture-message',1,'user','fixture message','{}',1,0,0)`
            } else if (member === "direct getValue") {
              yield* sql`CREATE TEMP TABLE kv AS SELECT * FROM main.kv WHERE 0`
              yield* sql`INSERT INTO temp.kv (thread_id,key,value) VALUES (${ref},'version','"fixture-version"')`
            }
            read.release()
            yield* Effect.promise(() => reached(finished, operation, "read under the changed snapshot"))
          } finally {
            if (member === "getMessages") {
              yield* sql`DROP TABLE IF EXISTS temp.messages`
            }
            if (member === "direct getValue") {
              yield* sql`DROP TABLE IF EXISTS temp.kv`
            }
            yield* sql`DROP TABLE temp.threads`
          }
        } finally {
          read.release()
          restore.release()
        }
        yield* Effect.promise(() => operation)
        expect({ outcome, sawFixture }).toStrictEqual({ outcome: "HandleExpired", sawFixture: false })
      }).pipe(Effect.provide(makeLayer(withAgentHooks(setup, { asker: ["observe"] }))))
    }
  )
}
