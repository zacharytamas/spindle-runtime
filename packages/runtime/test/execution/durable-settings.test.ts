import { describe, expect, it } from "@effect/vitest"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { gate as barrier } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { call, fixture } from "#runtime/test/cli/chat-process.ts"
import { exists, probe, query, queueFixtureArgs, setup, spawn } from "#runtime/test/cli/processes.ts"
import { row, seedChild, settled } from "#runtime/test/execution/tree-fixtures.ts"
import { storeAt } from "#runtime/test/store/contract-fixtures.ts"

const family = Effect.gen(function* family() {
  const threads = yield* ThreadStore
  const sql = yield* SqlClient
  const { id } = yield* threads.createThread({ agentId: "assistant" })
  const a = yield* seedChild(id, "assistant")
  const b = yield* seedChild(id, "assistant")
  yield* sql`UPDATE threads SET initialized_at=1 WHERE parent_id=${id}`
  yield* sql`UPDATE subagents SET parent_communication='explicit' WHERE reference IN (${a.id},${b.id})`
  return { root: id, first: a.id, second: b.id }
})

// Delay only the return of the first committed admission. A second SQLite connection below
// verifies the first queue row is already visible while the older sender is suspended.
const pauseAfterCommit = (db: string) => {
  const committed = barrier()
  const resume = barrier()
  let first = true
  const paused = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        admit: <E = never>(...args: Parameters<typeof store.admit<E>>) =>
          store.admit(...args).pipe(
            Effect.tap(() =>
              Effect.suspend(() => {
                if (!first) {
                  return Effect.void
                }
                first = false
                committed.release()
                return Effect.promise(() => resume.opened)
              })
            )
          ),
      })
    )
  ).pipe(Layer.provideMerge(storeAt(db)))
  return { paused, committed, resume }
}

const settingsRuntime = (db: string, stores = storeAt(db)) =>
  supervisorLayer({ stepCap: 4 }).pipe(Layer.provideMerge(Layer.merge(stores, Registry.layer(fixture("queue")))))
const oneTool = call("echo", { text: "cap witness" })
const fromPeer = (gate: string, db: string, id: string) =>
  Effect.gen(function* fromPeer() {
    const proc = yield* spawn(gate, probe, [
      "queue-message",
      "--thread",
      id,
      "--role",
      "user",
      "--content",
      oneTool,
      ...queueFixtureArgs,
      "--db",
      db,
    ])
    expect(yield* proc.exit, proc.err.join("\n")).toBe(0)
    return proc.pid
  })
const resultOf = (threadId: string) =>
  SqlClient.use((sql) =>
    Effect.gen(function* resultOf() {
      const roles = yield* sql<{ role: string }>`SELECT role FROM messages WHERE thread_id=${threadId} ORDER BY seq`
      return { reason: (yield* row(threadId))?.run_reason, roles: roles.map((m) => m.role) }
    })
  )
const capped = { reason: "max_total_steps", roles: ["user", "assistant", "tool"] }

const claimSiblings = () =>
  Effect.gen(function* claimSiblings() {
    const { gate, db, at } = yield* setup
    vi.stubEnv("SPINDLE_GATE_DIR", gate)
    yield* Effect.gen(function* claimSiblings() {
      const { root, first, second } = yield* family
      const supervisor = yield* ThreadSupervisor
      yield* supervisor.send(root, "set the cap", { stepCap: 1, turnCap: 7, retries: 2 })
      const local = yield* stateAtRest(first)
      yield* Effect.promise(() => local.queueMessage({ role: "user", content: oneTool }))
      yield* settled(first)
      const pid = yield* fromPeer(gate, db, second)
      expect(yield* exists(at(`request-${pid}-1.json`))).toBe(true)
      expect({ local: yield* resultOf(first), remote: yield* resultOf(second) }).toStrictEqual({
        local: capped,
        remote: capped,
      })
      const settings = (yield* row(root))?.settings_json
      expect(settings).toBeTypeOf("string")
      expect(JSON.parse(String(settings))).toMatchObject({ stepCap: 1, turnCap: 7, retries: 2 })
      for (const id of [first, second]) {
        expect((yield* row(id))?.settings_json).toBeNull()
      }
    }).pipe(Effect.provide(settingsRuntime(db)), Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

describe("durable tree settings", () => {
  it.live(
    "two processes with different defaults claim siblings with the step cap stored by the root send",
    claimSiblings,
    30_000
  )

  it.live(
    "a lower-sequence admission returning last cannot replace a sibling's newer settings on a fresh claim",
    () =>
      Effect.gen(function* () {
        const { gate, db, at } = yield* setup
        const { paused, committed, resume } = pauseAfterCommit(db)
        vi.stubEnv("SPINDLE_GATE_DIR", gate)
        yield* Effect.gen(function* () {
          const { root, first, second } = yield* family
          const supervisor = yield* ThreadSupervisor
          let newerSeq = 0
          const older = yield* Effect.forkScoped(supervisor.send(root, "old", { stepCap: 4 }))
          let visible: Record<string, unknown> | undefined
          try {
            yield* Effect.promise(() => committed.opened)
            const [old] = yield* query(
              db,
              "SELECT q.seq,t.* FROM queue q JOIN threads t ON t.id=q.thread_id WHERE t.id=?",
              [root]
            )
            expect(old?.seq).toStrictEqual(expect.any(Number))
            visible = old
            yield* supervisor.send(first, "replace the cap", {
              stepCap: 1,
              onAdmitted: (seq) => {
                newerSeq = seq
              },
            })
            expect(older.pollUnsafe()).toBeUndefined()
            expect(newerSeq).toBeGreaterThan(Number(old?.seq))
          } finally {
            resume.release()
          }
          yield* Fiber.join(older)
          const pid = yield* fromPeer(gate, db, second)
          expect(yield* exists(at(`request-${pid}-1.json`))).toBe(true)
          expect({ claim: yield* resultOf(second), seq: (yield* row(root))?.settings_seq }).toStrictEqual({
            claim: capped,
            seq: newerSeq,
          })
          expect(visible?.settings_seq).toBe(visible?.seq)
        }).pipe(Effect.provide(settingsRuntime(db, paused)), Effect.ensuring(Effect.sync(() => vi.unstubAllEnvs())))
      }).pipe(Effect.scoped, Effect.provide(PlatformLive)),
    30_000
  )
})
