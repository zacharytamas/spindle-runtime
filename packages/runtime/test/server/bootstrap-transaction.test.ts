import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook } from "@standardagents/spec"
import { Clock, Effect, Fiber, Option } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { gate } from "#conformance/scenarios/harness.ts"
import { processId } from "#platform"
import { RunStore } from "#runtime/store/RunStore.ts"
import { query } from "#runtime/test/cli/processes.ts"
import { credential, json, open } from "#runtime/test/server/app.ts"
import { children, posted, seedPending } from "#runtime/test/server/bootstrap-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

function blockingFixture(db: string) {
  const announced = gate(),
    waiting = gate(),
    release = gate()
  const observed: Record<string, unknown>[][] = []
  const snapshot = (child: string) =>
    Effect.runPromise(
      query(
        db,
        `SELECT r.status,s.reference
        FROM env_requests r JOIN threads t ON t.parent_id=r.parent_id
        JOIN subagents s ON s.reference=t.id JOIN subagent_waits w ON w.child=s.reference
        WHERE t.id=? AND w.outcome IS NULL`,
        [child],
      ),
    )
  const hook = defineHook({
    id: "observe",
    hook: "after_subagent_created",
    execute: async (_s, child) => {
      observed.push([...(await snapshot(child.threadId))])
      announced.release()
    },
  })
  const handle = defineHandler({
    execute: async (s) => {
      observed.push([...(await snapshot(s.threadId))])
      waiting.release()
      await release.opened
      await s.stopSession({ result: "finished" })
    },
  })
  const parent = defineAgent({
    name: "bootstrap_parent",
    hooks: ["observe"],
    sideA: {
      prompt: "assistant",
      subagents: [
        {
          agent: "bootstrap_worker",
          as: "work",
          scopedEnv: ["BOOT_VALUE"],
          blocking: true,
          parentCommunication: "explicit",
        },
      ],
    },
    sideB: { human: true },
  })
  const worker = defineAgent({ name: "bootstrap_worker", sideA: { handler: "handle" }, sideB: { human: true } })
  const layer = makeLayer(
    { provider: new ScriptedProvider([]), agents: [parent, worker], hooks: [hook], handlers: { handle } },
    { filename: db },
  )
  return { announced, waiting, release, observed, layer }
}

describe("blocking bootstrap", () => {
  it.live(
    "the creation hook and the waiting child see the consumed request from an independent connection",
    () =>
      withDatabaseFile((db) => {
        const { announced, waiting, release, observed, layer } = blockingFixture(db)
        return Effect.gen(function* () {
          const app = yield* open({}, "bootstrap_parent")
          const runs = yield* RunStore
          const holder = crypto.randomUUID(),
            flowId = crypto.randomUUID()
          yield* runs.acquireHolder({ id: holder, pid: processId })
          yield* runs.claimDirect(app.id, { holder, flowId })
          const row = yield* seedPending(app.id, flowId)
          const { headers } = yield* credential
          const send = yield* Effect.forkScoped(
            app.call(`variables/${row.id}`, posted(headers, { BOOT_VALUE: crypto.randomUUID() })),
          )
          yield* Effect.addFinalizer(() => Effect.sync(release.release))
          const both = Effect.promise(() => Promise.all([announced.opened, waiting.opened]))
          // A refusal is terminal. A successful 201 may arrive before the observers, which still must both run.
          const response = Effect.flatMap(Fiber.join(send), (r) => (r.status === 201 ? both : Effect.void))
          yield* Effect.raceFirst(both, response)
          const [child] = yield* query(db, "SELECT id FROM threads WHERE parent_id=?", [app.id])
          expect.assert(child, "no committed child while the bootstrap's handler is held")
          expect(observed).toEqual([
            [{ status: "consumed", reference: child.id }],
            [{ status: "consumed", reference: child.id }],
          ])
          release.release()
          const done = yield* Fiber.join(send)
          expect([done.status, yield* json(done)]).toEqual([201, { reference: child.id }])
        }).pipe(Effect.provide(layer))
      }),
    15000,
  )
})

describe("bootstrap deadline", () => {
  it.live("answers at the commit within the request deadline while the creation hook still runs", () => {
    const entered = gate(),
      release = gate(),
      finished = gate()
    const hook = defineHook({
      id: "slow",
      hook: "after_subagent_created",
      execute: async () => {
        entered.release()
        await release.opened
        finished.release()
      },
    })
    const parent = defineAgent({
      name: "bootstrap_parent",
      hooks: ["slow"],
      sideA: {
        prompt: "assistant",
        subagents: [
          { agent: "bootstrap_worker", as: "work", scopedEnv: ["BOOT_VALUE"], parentCommunication: "explicit" },
        ],
      },
      sideB: { human: true },
    })
    const worker = defineAgent({ name: "bootstrap_worker", sideA: { handler: "handle" }, sideB: { human: true } })
    const handle = defineHandler({ execute: async () => {} })
    const layer = makeLayer({
      provider: new ScriptedProvider([]),
      agents: [parent, worker],
      hooks: [hook],
      handlers: { handle },
    })
    return Effect.gen(function* () {
      const deadline = 1000
      const app = yield* open({ endpointTimeoutMs: deadline }, "bootstrap_parent")
      const row = yield* seedPending(app.id)
      const { headers } = yield* credential
      yield* Effect.addFinalizer(() => Effect.sync(release.release))
      const started = yield* Clock.currentTimeMillis
      const post = app.call(`variables/${row.id}`, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
      const answered = yield* Effect.timeoutOption(post, "3 seconds")
      const elapsed = (yield* Clock.currentTimeMillis) - started
      expect.assert(Option.isSome(answered), "POST waited for the creation hook")
      const [child] = yield* children(app.id)
      expect.assert(child, "the POST booted no child")
      expect([answered.value.status, yield* json(answered.value)]).toEqual([201, { reference: child.id }])
      expect(elapsed).toBeLessThan(deadline)
      // The hook still runs, under the supervisor, after the response.
      yield* Effect.promise(() => entered.opened)
      release.release()
      yield* Effect.promise(() => finished.opened)
    }).pipe(Effect.provide(layer))
  })
})
