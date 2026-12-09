import { describe, expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook } from "@standardagents/spec"
import { Clock, Deferred, Duration, Effect, Fiber, Option } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { processId } from "#platform"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { query } from "#runtime/test/cli/processes.ts"
import { credential, json, open } from "#runtime/test/server/app.ts"
import { children, posted, seedPending } from "#runtime/test/server/bootstrap-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const blockingFixture = (db: string) => {
  const announced = gate()
  const waiting = gate()
  const release = gate()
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
          const holder = crypto.randomUUID()
          const flowId = crypto.randomUUID()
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
          expect([done.status, yield* json(done)]).toStrictEqual([201, { reference: child.id }])
        }).pipe(Effect.provide(layer))
      }),
    15_000,
  )
})

// A parent whose one creation hook is the given hook, over a worker whose handler returns at once.
const hookedLayer = (hook: ReturnType<typeof defineHook>, options?: Parameters<typeof makeLayer>[1]) => {
  const parent = defineAgent({
    name: "bootstrap_parent",
    hooks: [hook.id],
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
  const setup = { provider: new ScriptedProvider([]), agents: [parent, worker], hooks: [hook], handlers: { handle } }
  return makeLayer(setup, options)
}

describe("bootstrap deadline", () => {
  it.live("answers at the commit within the request deadline while the creation hook still runs", () => {
    const entered = gate()
    const release = gate()
    const finished = gate()
    const hook = defineHook({
      id: "slow",
      hook: "after_subagent_created",
      execute: async () => {
        entered.release()
        await release.opened
        finished.release()
      },
    })
    const layer = hookedLayer(hook)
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
      expect([answered.value.status, yield* json(answered.value)]).toStrictEqual([201, { reference: child.id }])
      expect(elapsed).toBeLessThan(deadline)
      // The hook still runs, under the supervisor, after the response.
      yield* Effect.promise(() => entered.opened)
      release.release()
      yield* Effect.promise(() => finished.opened)
    }).pipe(Effect.provide(layer))
  })

  it.live("cuts the creation hook it runs after the commit at the server's hook limit", () => {
    const release = gate()
    const hook = defineHook({ id: "stuck", hook: "after_subagent_created", execute: () => release.opened })
    const logs: string[] = []
    const layer = hookedLayer(hook, { defaults: { hookLimit: 50 }, logs })
    return Effect.gen(function* () {
      const app = yield* open({}, "bootstrap_parent")
      const row = yield* seedPending(app.id)
      const { headers } = yield* credential
      yield* Effect.addFinalizer(() => Effect.sync(release.release))
      const boot = yield* app.call(`variables/${row.id}`, posted(headers, { BOOT_VALUE: crypto.randomUUID() }))
      expect(boot.status).toBe(201)
      const limit = `did not settle within ${Duration.format(Duration.millis(50))}`
      const cut = Effect.gen(function* () {
        while (!logs.some((line) => line.includes("Hook stuck") && line.includes(limit))) {
          yield* Effect.sleep("20 millis")
        }
      })
      // The default limit is 30 seconds, so a hook cut well before that ran under the configured one.
      const seen = yield* Effect.timeoutOption(cut, "3 seconds")
      expect.assert(Option.isSome(seen), `the hook was not cut at 50 ms:\n${logs.join("\n")}`)
    }).pipe(Effect.provide(layer))
  })

  // Bugbot on 60262d8d: work for a tree whose root cannot be read still runs, forked, under the server's hook limit.
  it.live("runs background work for a tree it cannot read under the server's hook limit", () => {
    const hook = defineHook({ id: "unused", hook: "after_subagent_created", execute: async () => {} })
    return Effect.gen(function* () {
      const limit = yield* Deferred.make<Duration.Duration>()
      const work = Effect.flatMap(HookTimeout, (value) => Deferred.succeed(limit, value))
      const sql = yield* SqlClient
      // With the table away the root read fails with an SqlError, the one way it fails.
      yield* sql`ALTER TABLE threads RENAME TO threads_away`
      yield* ThreadSupervisor.use((s) => s.background("any-thread", Effect.asVoid(work)))
      const seen = yield* Deferred.await(limit).pipe(Effect.timeoutOption("3 seconds"))
      yield* sql`ALTER TABLE threads_away RENAME TO threads`
      expect(Option.map(seen, Duration.toMillis)).toStrictEqual(Option.some(50))
    }).pipe(Effect.provide(hookedLayer(hook, { defaults: { hookLimit: 50 } })))
  })
})
