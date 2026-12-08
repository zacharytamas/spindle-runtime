import { describe, expect, it } from "@effect/vitest"
import { definePrompt } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import type { Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { row } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const held = (id: string) => Effect.map(row(id), (thread) => thread?.work_held)
// The poll sleeps for 250 ms. Advance past several ticks so a negative observation has a defined end.
const polls = TestClock.adjust("1 second")

// Real time for a validator's promise and a provider's reply, and test time for the control polls between them.
const until = (done: () => boolean) =>
  Effect.gen(function* until() {
    for (let tries = 0; tries < 100 && !done(); tries++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
      yield* TestClock.adjust("250 millis")
    }
  })

// A parent whose blocking subagent_create waits in its argument validator, before it commits its wait, until the test
// releases it. The child answers with one model call.
const validatedParent = () => {
  const entered = gate()
  const release = gate()
  const topic = z.string().refine(async () => {
    entered.release()
    await release.opened
    return true
  })
  const base = upwardSetup([calls("finish", { result: "answer" })], {
    setup: {
      side: {
        subagents: [
          { agent: "asker", blocking: true, initUserMessageProperty: "topic", parentCommunication: "explicit" },
        ],
        stopOnResponse: true,
      },
      provider: new ScriptedProvider([
        calls("subagent_create", { agent: "asker", name: "child", arguments: { topic: "request" } }),
        { text: "end" },
      ]),
    },
  })
  const prompts = (base.setup.prompts ?? []).map((prompt) =>
    definePrompt({ ...prompt, requiredSchema: z.object({ topic }) })
  )
  return { entered, release, provider: base.provider, setup: { ...base.setup, prompts } }
}

// Once the parent's sender has returned, or the wait for it has ended, what the stop left in the tree.
const afterStop = (root: string, sender: Fiber.Fiber<unknown, unknown>, childCalls: () => number) =>
  Effect.gen(function* afterStop() {
    const sql = yield* SqlClient
    yield* until(() => sender.pollUnsafe() !== undefined)
    const after = {
      done: sender.pollUnsafe() !== undefined,
      held: yield* held(root),
      child:
        yield* sql`SELECT run_state, initialized_at IS NOT NULL AS initialized FROM threads WHERE parent_id=${root}`,
      waits: yield* sql`SELECT outcome FROM subagent_waits`,
      childCalls: childCalls(),
    }
    if (!after.done) {
      yield* (yield* ThreadSupervisor).abortAll(true)
    }
    return after
  })

describe("fix round 2, the durable stop", () => {
  // Recheck 1, finding B: the stopped run's argument validator returns after the stop and after the polls that see no
  // wait, and only then does the run commit its blocking wait. The stop still owns its hold, so the child runs.
  it.effect("item B a blocking wait that a stopped run makes after the stop still starts its child", () => {
    const parent = validatedParent()
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const sql = yield* SqlClient
      const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const sender = yield* Effect.forkChild(local.send(root, "start"))
      yield* Effect.promise(() => parent.entered.opened)
      expect(yield* local.stopAll).toBe(true)
      yield* polls
      parent.release.release()
      const after = yield* afterStop(root, sender, () => parent.provider.requests.length)
      expect({ ...after, pending: yield* sql`SELECT seq FROM queue WHERE disposition='pending'` }).toEqual({
        done: true,
        held: 1,
        child: [{ run_state: "idle", initialized: 1 }],
        waits: [],
        pending: [],
        childCalls: 1,
      })
    }).pipe(Effect.provide(makeLayer(parent.setup)))
  })
})

// The second human send's admission returns to the supervisor only once the test releases it, after its commit.
const pausedSecondSend = (committed: ReturnType<typeof gate>, resume: ReturnType<typeof gate>) =>
  Layer.effect(
    RunStore,
    RunStore.use((store) => {
      let sends = 0
      return Effect.succeed({
        ...store,
        admit: <E = never>(...args: Parameters<typeof store.admit<E>>) =>
          Effect.tap(store.admit<E>(...args), () =>
            args[7] !== undefined && ++sends === 2
              ? Effect.andThen(
                  Effect.sync(committed.release),
                  Effect.promise(() => resume.opened)
                )
              : Effect.void
          ),
      })
    })
  ).pipe(Layer.provideMerge(inMemory))

describe("quality review, the durable stop", () => {
  // Finding 2: a send to the tree commits, the running parent accepts the stop, and only then does that send's admission
  // return to the supervisor. The stop's hold names that send, so the stop still lets the parent's late wait start its
  // child, and the parent finishes.
  it.effect("finding 2 a send that returns after the stop leaves the stop able to start its run's child", () => {
    const parent = validatedParent()
    const committed = gate()
    const resume = gate()
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const sender = yield* Effect.forkChild(local.send(root, "start"))
      yield* Effect.promise(() => parent.entered.opened)
      let returned = false
      const onAdmitted = () => {
        returned = true
      }
      yield* Effect.forkChild(local.send(root, "later", { onAdmitted }))
      yield* Effect.promise(() => committed.opened)
      expect(yield* local.stopAll).toBe(true)
      resume.release()
      yield* until(() => returned)
      parent.release.release()
      expect({ returned, ...(yield* afterStop(root, sender, () => parent.provider.requests.length)) }).toEqual({
        returned: true,
        done: true,
        held: 1,
        child: [{ run_state: "idle", initialized: 1 }],
        waits: [],
        childCalls: 1,
      })
    }).pipe(Effect.provide(makeLayer(parent.setup, { stores: pausedSecondSend(committed, resume) })))
  })
})
