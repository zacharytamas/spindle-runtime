import { describe, expect, it } from "@effect/vitest"
import { definePrompt } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { gate } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { row } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const held = (id: string) => Effect.map(row(id), (thread) => thread?.work_held)
// The poll sleeps for 250 ms. Advance past several ticks so a negative observation has a defined end.
const polls = TestClock.adjust("1 second")

// Real time for a validator's promise and a provider's reply, and test time for the control polls between them.
const until = (done: () => boolean) =>
  Effect.gen(function* () {
    for (let tries = 0; tries < 100 && !done(); tries++) {
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)))
      yield* TestClock.adjust("250 millis")
    }
  })

describe("fix round 2, the durable stop", () => {
  // Recheck 1, finding B: the stopped run's argument validator returns after the stop and after the polls that see no
  // wait, and only then does the run commit its blocking wait. The stop still owns its hold, so the child runs.
  it.effect("item B a blocking wait that a stopped run makes after the stop still starts its child", () => {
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
      definePrompt({ ...prompt, requiredSchema: z.object({ topic }) }),
    )
    return Effect.gen(function* () {
      const local = yield* ThreadSupervisor
      const sql = yield* SqlClient
      const { id: root } = yield* ThreadStore.use((threads) => threads.createThread({ agentId: "assistant" }))
      const sender = yield* Effect.forkChild(local.send(root, "start"))
      yield* Effect.promise(() => entered.opened)
      expect(yield* local.stopAll).toBe(true)
      yield* polls
      release.release()
      yield* until(() => sender.pollUnsafe() !== undefined)
      const done = sender.pollUnsafe() !== undefined
      const after = {
        done,
        held: yield* held(root),
        child:
          yield* sql`SELECT run_state, initialized_at IS NOT NULL AS initialized FROM threads WHERE parent_id=${root}`,
        waits: yield* sql`SELECT outcome FROM subagent_waits`,
        pending: yield* sql`SELECT seq FROM queue WHERE disposition='pending'`,
        childCalls: base.provider.requests.length,
      }
      if (!done) yield* local.abortAll(true)
      expect(after).toEqual({
        done: true,
        held: 1,
        child: [{ run_state: "idle", initialized: 1 }],
        waits: [],
        pending: [],
        childCalls: 1,
      })
    }).pipe(Effect.provide(makeLayer({ ...base.setup, prompts })))
  })
})
