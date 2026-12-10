import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Clock, Effect, Fiber, Latch, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { CurrentTransformer } from "effect/sql/Statement"
import type { Transformer } from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import type { Claim } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { deadlineAfter, deletion, expectMembers } from "#runtime/test/execution/deletion-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { invoke, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { appLayer } from "#runtime/test/server/app.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const blockingTool = (count: number) => {
  const entered = gate()
  const aborted = gate()
  const release = gate()
  const signals = new Map<string, AbortSignal>()
  const wait = defineTool({
    description: "Wait until released",
    execute: async (state) => {
      const signal = state.execution?.abortSignal
      expect.assert(signal)
      signals.set(state.threadId, signal)
      if (signals.size === count) {
        entered.release()
      }
      signal.addEventListener(
        "abort",
        () => {
          if ([...signals.values()].filter((active) => active.aborted).length === count) {
            aborted.release()
          }
        },
        { once: true },
      )
      await release.opened
      return ok("finished")
    },
  })
  const { setup, layer } = treeSetup({}, { tools: { wait } })
  return {
    signals,
    entered: Effect.promise(() => entered.opened),
    aborted: Effect.promise(() => aborted.opened),
    release: release.release,
    setup,
    layer,
  }
}

// A RunStore whose direct claims of the armed thread commit, then pause before the supervisor attaches their run.
const pausedClaims = () => {
  const committed = Latch.makeUnsafe()
  const resume = Latch.makeUnsafe()
  const armed = new Set<string>()
  const stores = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        claimDirect: (thread: string, claim: Claim, origin?: Parameters<typeof store.claimDirect>[2]) =>
          Effect.tap(store.claimDirect(thread, claim, origin), () =>
            armed.delete(thread) ? Effect.andThen(committed.open, resume.await) : Effect.void,
          ),
      }),
    ),
  ).pipe(Layer.provideMerge(inMemory))
  return { stores, armed, committed: committed.await, resume: () => resume.openUnsafe() }
}

describe("deletion mark", () => {
  it.effect("includes the racing child that holds the write lock and refuses the next child", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const root = yield* threads.createThread({ agentId: "assistant" })
      const parent = yield* threads.createThread({ agentId: "assistant", parentId: root.id })
      const mark = yield* deletion()
      const writing = Latch.makeUnsafe()
      const commit = Latch.makeUnsafe()
      const create = threads.createThread({ agentId: "assistant", parentId: parent.id }, () =>
        Effect.andThen(writing.open, commit.await),
      )
      const creating = yield* Effect.forkChild(create)
      yield* writing.await
      const marking = yield* Effect.forkChild(mark(parent.id), { startImmediately: true })
      commit.openUnsafe()
      const child = yield* Fiber.join(creating)
      yield* Fiber.join(marking)
      yield* expectMembers(parent.id, [parent.id, child.id])
      expect(yield* Effect.result(threads.createThread({ agentId: "assistant", parentId: child.id }))).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ThreadDeleting" },
      })
      const sql = yield* SqlClient
      expect(yield* sql`SELECT deleting_at,terminated_at FROM threads WHERE id=${root.id}`).toEqual([
        { deleting_at: null, terminated_at: null },
      ])
    }).pipe(Effect.provide(appLayer())),
  )

  it.live("clears queued work and scheduled effects throughout the subtree and aborts every live tool", () => {
    const tools = blockingTool(2)
    return Effect.gen(function* () {
      const { id, ref } = yield* family
      const sql = yield* SqlClient
      const threads = yield* ThreadStore
      const leaf = yield* threads.createThread({ agentId: "assistant", parentId: ref })
      const other = yield* threads.createThread({ agentId: "assistant" })
      try {
        const running = yield* Effect.forkChild(
          Effect.all([invoke(id, "wait"), invoke(ref, "wait")], { concurrency: 2 }),
        )
        yield* tools.entered
        for (const thread of [id, ref, leaf.id, other.id]) {
          yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,disposition) VALUES
           (${thread},'message','{"role":"user","content":"queued"}',1,'pending'),
           (${thread},'message','{"role":"user","content":"failed"}',2,'failed_delivery')`
          yield* sql`INSERT INTO effects(id,thread_id,name,target,args,scheduled_at,created_at)
           VALUES(${thread},${thread},'later','wait','{}',9000000000000000,1)`
        }
        const mark = yield* deletion()
        const marking = yield* Effect.forkChild(mark(id))
        yield* Effect.raceFirst(tools.aborted, Fiber.join(marking))
        expect([...tools.signals.keys()].toSorted()).toEqual([id, ref].toSorted())
        for (const signal of tools.signals.values()) {
          expect(signal.aborted).toBe(true)
        }
        expect(marking.pollUnsafe()).toBeUndefined()
        yield* expectMembers(id, [id, ref, leaf.id])
        expect(yield* sql`SELECT thread_id FROM queue ORDER BY seq`).toEqual([
          { thread_id: other.id },
          { thread_id: other.id },
        ])
        expect(yield* sql`SELECT thread_id FROM effects`).toEqual([{ thread_id: other.id }])
        expect(yield* sql`SELECT deleting_at,terminated_at FROM threads WHERE id=${other.id}`).toEqual([
          { deleting_at: null, terminated_at: null },
        ])
        tools.release()
        yield* Fiber.join(marking)
        yield* Fiber.join(running)
      } finally {
        tools.release()
      }
    }).pipe(Effect.provide(tools.layer))
  })

  it.effect("times out with the entire set marked while an aborted tool remains unsettled", () => {
    const tools = blockingTool(1)
    return Effect.gen(function* () {
      const { id, ref } = yield* family
      try {
        yield* Effect.forkChild(invoke(ref, "wait"))
        yield* tools.entered
        const mark = yield* deletion()
        const result = yield* Effect.forkChild(Effect.result(mark(id, yield* deadlineAfter(1000))))
        yield* Effect.raceFirst(tools.aborted, Fiber.join(result))
        expect(tools.signals.get(ref)?.aborted).toBe(true)
        expect(result.pollUnsafe()).toBeUndefined()
        yield* TestClock.adjust("1 second")
        expect(yield* Fiber.join(result)).toMatchObject({ _tag: "Failure", failure: "deletion deadline" })
        yield* expectMembers(id, [id, ref])
      } finally {
        tools.release()
      }
    }).pipe(Effect.provide(tools.layer))
  })

  it.effect("keeps an aborted tool from the control poll after a deadline, so a retry waits for its settlement", () => {
    const tools = blockingTool(1)
    return Effect.gen(function* () {
      const { id, ref } = yield* family
      try {
        const running = yield* Effect.forkChild(invoke(ref, "wait"))
        yield* tools.entered
        const mark = yield* deletion()
        const first = yield* Effect.forkChild(Effect.result(mark(id, yield* deadlineAfter(1000))))
        yield* Effect.raceFirst(tools.aborted, Fiber.join(first))
        yield* TestClock.adjust("1 second")
        expect(yield* Fiber.join(first)).toMatchObject({ _tag: "Failure", failure: "deletion deadline" })
        // Several control polls pass while the aborted tool still runs.
        yield* TestClock.adjust("2 seconds")
        const retry = yield* Effect.forkChild(mark(id))
        yield* TestClock.adjust("1 second")
        expect(retry.pollUnsafe()).toBeUndefined()
        tools.release()
        expect(yield* Fiber.join(retry)).toEqual(expect.arrayContaining([id, ref]))
        yield* Fiber.join(running)
      } finally {
        tools.release()
      }
    }).pipe(Effect.provide(tools.layer))
  })

  it.effect("waits for a claim that committed before the mark and starts no work from it", () => {
    const tools = blockingTool(1)
    const claims = pausedClaims()
    return Effect.gen(function* () {
      const { id } = yield* family
      try {
        claims.armed.add(id)
        const running = yield* Effect.forkChild(invoke(id, "wait"))
        yield* claims.committed
        const mark = yield* deletion()
        const marking = yield* Effect.forkChild(mark(id))
        yield* TestClock.adjust("1 second")
        expect(marking.pollUnsafe()).toBeUndefined()
        claims.resume()
        yield* Fiber.join(marking)
        yield* Fiber.join(running)
        expect(tools.signals.size).toBe(0)
      } finally {
        claims.resume()
        tools.release()
      }
    }).pipe(Effect.provide(makeLayer(tools.setup, { stores: claims.stores })))
  })

  it.effect("answers late when its waits end at or after the deadline", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const { id } = yield* threads.createThread({ agentId: "assistant" })
      // A clock whose timers never fire, so only the check after the waits can see the deadline pass.
      let now = 1_700_000_000_000_000_000n
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => Number(now / 1_000_000n),
        currentTimeMillis: Effect.sync(() => Number(now / 1_000_000n)),
        currentTimeNanosUnsafe: () => now,
        currentTimeNanos: Effect.sync(() => now),
        monotonicTimeNanosUnsafe: () => now,
        monotonicTimeNanos: Effect.sync(() => now),
        sleep: () => Effect.never,
      }
      const streams = {
        quiesce: () =>
          Effect.sync(() => {
            now += 2_000_000_000n
          }),
      }
      const deadline = { at: now + 1_000_000_000n, late: () => "deletion deadline" as const }
      const result = yield* (yield* ThreadSupervisor)
        .markForDeletion(id, { streams, deadline })
        .pipe(Effect.provideService(Clock.Clock, clock), Effect.result)
      expect(result).toMatchObject({ _tag: "Failure", failure: "deletion deadline" })
      yield* expectMembers(id, [id])
    }).pipe(Effect.provide(appLayer())),
  )

  it.effect("rolls back when the deadline passes during final delete and keeps a committed purge result", () =>
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      const sql = yield* SqlClient
      const { id } = yield* threads.createThread({ agentId: "assistant" })
      let now = 1_700_000_000_000_000_000n
      const clock: Clock.Clock = {
        currentTimeMillisUnsafe: () => Number(now / 1_000_000n),
        currentTimeMillis: Effect.sync(() => Number(now / 1_000_000n)),
        currentTimeNanosUnsafe: () => now,
        currentTimeNanos: Effect.sync(() => now),
        monotonicTimeNanosUnsafe: () => now,
        monotonicTimeNanos: Effect.sync(() => now),
        sleep: () => Effect.never,
      }
      const streams = { quiesce: () => Effect.void }
      const deadline = { at: now + 1_000_000_000n, late: () => "deletion deadline" as const }
      const expireOnDeletions: Transformer = (statement) => {
        const [query] = statement.compile()
        if (query.startsWith("DELETE FROM deletions")) {
          now += 2_000_000_000n
        }
        return Effect.succeed(statement)
      }
      const late = yield* (yield* ThreadSupervisor)
        .deleteThread(id, { streams, deadline })
        .pipe(
          Effect.provideService(Clock.Clock, clock),
          Effect.provideService(CurrentTransformer, expireOnDeletions),
          Effect.result,
        )
      expect(late).toMatchObject({ _tag: "Failure", failure: "deletion deadline" })
      yield* expectMembers(id, [id])
      expect(yield* sql`SELECT deletion FROM deletions WHERE deletion=${id}`).toEqual([{ deletion: id }])

      // Once the final transaction passes its check and commits, a clock crossing on COMMIT still returns the members.
      // M5-4: COMMIT runs outside CurrentTransformer, so the final delete registers the crossing to run after the commit.
      const nextDeadline = { at: now + 1_000_000_000n, late: () => "deletion deadline" as const }
      let fired = false
      const expireOnCommit: Transformer = (statement) => {
        const [query] = statement.compile()
        const crossing = sql.afterCommit(
          Effect.sync(() => {
            fired = true
            now += 2_000_000_000n
          }),
        )
        return Effect.as(query.startsWith("DELETE FROM deletions") ? crossing : Effect.void, statement)
      }
      const committed = yield* (yield* ThreadSupervisor)
        .deleteThread(id, { streams, deadline: nextDeadline })
        .pipe(Effect.provideService(Clock.Clock, clock), Effect.provideService(CurrentTransformer, expireOnCommit))
      expect({ committed, fired }).toEqual({ committed: [id], fired: true })
      expect(yield* sql`SELECT id FROM threads WHERE id=${id}`).toEqual([])
      expect(yield* sql`SELECT deletion FROM deletions WHERE deletion=${id}`).toEqual([])
    }).pipe(Effect.provide(appLayer())),
  )
})
