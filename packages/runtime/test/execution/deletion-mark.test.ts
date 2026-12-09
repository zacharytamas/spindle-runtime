import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Effect, Fiber, Latch } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { deadlineAfter, deletion, expectMembers } from "#runtime/test/execution/deletion-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { invoke, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { appLayer } from "#runtime/test/server/app.ts"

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
  return {
    signals,
    entered: Effect.promise(() => entered.opened),
    aborted: Effect.promise(() => aborted.opened),
    release: release.release,
    layer: treeSetup({}, { tools: { wait } }).layer,
  }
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
})
