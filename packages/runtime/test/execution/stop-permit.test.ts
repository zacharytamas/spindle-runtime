import { expect, it } from "@effect/vitest"
import { Effect, Fiber, Latch, Option, Semaphore } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { watching } from "#runtime/execution/blocking.ts"
import { Execution } from "#runtime/execution/Execution.ts"
import { dropFlow, treeMethods } from "#runtime/execution/tree-work.ts"
import type { Flow } from "#runtime/execution/tree-work.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { seedChild } from "#runtime/test/execution/tree-fixtures.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

// A permit lets the stopping process start a child of its own live wait on the tree it held. It ends with the run that
// accepted the stop, so a run that settles while the hold is being written must leave none behind.
for (const settles of ["during", "after"] as const) {
  it.effect(`a run that settles ${settles} the hold write leaves no permit on the held tree`, () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const runStore = yield* RunStore
      const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const child = (yield* seedChild(root)).id
      const writing = Latch.makeUnsafe()
      const write = Latch.makeUnsafe()
      const flow: Flow = { id: "stopped-flow", threadId: root, run: new Execution("stopped-flow") }
      const flows = new Map([[flow.id, flow]])
      const tree = treeMethods({
        runStore: {
          ...runStore,
          holdTrees: (threads) =>
            Effect.sync(() => writing.openUnsafe()).pipe(
              Effect.andThen(write.await),
              Effect.andThen(runStore.holdTrees(threads)),
            ),
        },
        holderId: "holder",
        scanScope: "opened",
        flows,
        poll: Semaphore.makeUnsafe(1),
        stores: yield* Effect.context<Stores>(),
        isClosing: () => false,
        claimStart: () => Effect.void,
        claimEffect: () => Effect.void,
        ambient: Option.none(),
      })
      yield* sql`INSERT INTO queue(thread_id,kind,payload,queued_at,wake)
        VALUES(${child},'message','{"role":"user","content":"assignment"}',0,1)`
      yield* sql`INSERT INTO subagent_waits(wait_id,child,origin_flow,entry_seq,secret_names)
        SELECT 'late-wait', ${child}, 'later-flow', max(seq), '[]' FROM queue`
      const { stop } = tree.startClaim({ holder: "holder", flowId: "child-flow" })
      const mayStart = watching(
        { waitId: "late-wait" } as Parameters<typeof watching>[0],
        child,
        Effect.gen(function* () {
          return yield* stop?.exempt(child, yield* runStore.treeRoot(root)) ?? Effect.succeed(false)
        }),
      )

      const stopping = yield* Effect.forkChild(tree.stopAll)
      yield* writing.await
      if (settles === "during") {
        dropFlow(flows, flow.id)
      }
      write.openUnsafe()
      expect(yield* Fiber.join(stopping)).toBe(true)
      expect(yield* mayStart).toBe(settles === "after")
      dropFlow(flows, flow.id)
      expect(yield* mayStart).toBe(false)
    }).pipe(Effect.provide(inMemory)),
  )
}
