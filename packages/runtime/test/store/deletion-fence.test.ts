import { describe, expect, it } from "@effect/vitest"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { claim, inMemory } from "#runtime/test/store/contract-fixtures.ts"

const markedThread = Effect.gen(function* () {
  const sql = yield* SqlClient
  const threads = yield* ThreadStore
  const { id } = yield* threads.createThread({ agentId: "assistant" })
  const runs = yield* RunStore
  const messages = yield* MessageStore
  const message = { kind: "message", message: { role: "user", content: "waiting" } } as const
  const alarm = { name: "alarm", target: "alarm", args: {}, delay: 0 }
  const secrets = { values: new Set<string>(), names: new Set<string>() }
  yield* runs.admit(id, message, undefined, external, false, [], true)
  yield* runs.scheduleEffect(id, alarm, external, secrets)
  yield* sql`UPDATE threads SET deleting_at=1 WHERE id=${id}`
  const snapshot = Effect.all(
    {
      threads: sql`SELECT * FROM threads ORDER BY id`,
      queue: sql`SELECT * FROM queue ORDER BY seq`,
      effects: sql`SELECT * FROM effects ORDER BY id`,
      history: sql`SELECT * FROM messages ORDER BY seq`,
    },
    { concurrency: 1 },
  )
  return { id, threads, runs, messages, message, alarm, secrets, snapshot }
})

const refuses = <A, E>(operation: string, run: (fixture: Effect.Success<typeof markedThread>) => Effect.Effect<A, E>) =>
  it.effect(`refuses ${operation} on a marked thread with ThreadDeleting`, () =>
    Effect.gen(function* () {
      const fixture = yield* markedThread
      const before = yield* fixture.snapshot
      const result = yield* Effect.result(run(fixture))
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ThreadDeleting" } })
      expect(yield* fixture.snapshot).toEqual(before)
    }).pipe(Effect.provide(inMemory)),
  )

describe("deletion fence", () => {
  refuses("child creation", ({ id, threads }) => threads.createThread({ agentId: "assistant", parentId: id }))
  refuses("external message insert", ({ id, messages }) =>
    messages.insertMessage(id, { id: "post", role: "user", content: "hello", created_at: 1 }, external),
  )
  refuses("queue admission", ({ id, runs, message }) => runs.admit(id, message, undefined, external))
  refuses("effect scheduling", ({ id, runs, alarm, secrets }) => runs.scheduleEffect(id, alarm, external, secrets))
  refuses("direct claim", ({ id, runs }) => runs.claimDirect(id, claim))
  refuses("queued claim", ({ id, runs }) => runs.claim(id, claim))
  refuses("effect claim", ({ id, runs }) => runs.claimEffect(id, claim))
  refuses("wake claim", ({ id, runs }) => runs.claimStart(id, claim))
  refuses("tag update", ({ id, threads }) => threads.setTags(id, ["late"]))
})
