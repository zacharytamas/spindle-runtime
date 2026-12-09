import { describe, expect, it } from "@effect/vitest"
import { Context, Effect, Fiber, Latch, Option } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { gate } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { credential, json, open } from "#runtime/test/server/app.ts"
import { sendLayer } from "#runtime/test/server/client-send-fixtures.ts"

const gatedReply = (text: string) => {
  const entered = gate()
  const leave = gate()
  return {
    entered: Effect.promise(() => entered.opened),
    release: leave.release,
    step: async () => {
      entered.release()
      await leave.opened
      return { text }
    },
  }
}

const beforeSettlement = (runs: RunStore["Service"]) => {
  const entered = Promise.withResolvers<Parameters<typeof runs.settle>>()
  const release = Latch.makeUnsafe()
  const { settle } = runs
  const spy = vi.spyOn(runs, "settle").mockImplementationOnce((...args) => {
    entered.resolve(args)
    return Effect.andThen(release.await, settle(...args))
  })
  return {
    entered: Effect.promise(() => entered.promise),
    release: () => release.openUnsafe(),
    close: () => {
      release.openUnsafe()
      spy.mockRestore()
    },
  }
}

// Holds the first claim between its commit and the attach that publishes its execution.
const beforeAttach = (threads: ThreadStore["Service"]) => {
  const entered = Latch.makeUnsafe()
  const release = Latch.makeUnsafe()
  const { classified } = threads
  const spy = vi.spyOn(threads, "classified").mockImplementationOnce((...args) => {
    entered.openUnsafe()
    return Effect.andThen(release.await, classified(...args))
  })
  return {
    entered: entered.await,
    release: () => release.openUnsafe(),
    close: () => {
      release.openUnsafe()
      spy.mockRestore()
    },
  }
}

const fromStop = Context.Reference<boolean>("test/client-stop-request", { defaultValue: () => false })

// Suspend only the stop request, after its outer SQLite transaction has released the writer lock.
const afterStopCommit = (sql: SqlClient, thread: string, flow: string) => {
  const committed = Latch.makeUnsafe()
  const release = Latch.makeUnsafe()
  const transaction = sql.withTransaction
  const pause = Effect.gen(function* () {
    if (!(yield* fromStop) || Option.isSome(yield* Effect.serviceOption(sql.transactionService))) {
      return
    }
    const [row] = yield* sql`SELECT * FROM threads WHERE id=${thread}`
    if (row?.stop_flow === flow) {
      committed.openUnsafe()
      yield* release.await
    }
  })
  const spy = vi
    .spyOn(sql, "withTransaction")
    .mockImplementation((effect) => transaction(effect).pipe(Effect.tap(() => pause)))
  return {
    committed: committed.await,
    release: () => release.openUnsafe(),
    close: () => {
      release.openUnsafe()
      spy.mockRestore()
    },
  }
}

describe("client stop races", () => {
  it.live(
    "returns 200 before settlement and aborts the blocked provider without adding a message or holding the tree",
    () => {
      const provider = gatedReply("must never arrive")
      return Effect.gen(function* () {
        const app = yield* open({ prefix: "/api" })
        const { headers } = yield* credential
        const sql = yield* SqlClient
        const supervisor = yield* ThreadSupervisor
        const wait = beforeSettlement(yield* RunStore)
        yield* Effect.gen(function* () {
          const sending = yield* Effect.forkScoped(supervisor.send(app.id, "start"))
          yield* provider.entered
          const messages = sql`SELECT * FROM messages WHERE thread_id=${app.id} ORDER BY seq`
          const before = yield* messages
          expect(before).toMatchObject([{ role: "user", content: "start" }])
          const [active] = yield* sql<{
            flow_id: string
          }>`SELECT flow_id FROM threads WHERE id=${app.id} AND run_state='running'`
          expect.assert(active?.flow_id)
          const r = yield* app.call("stop", { method: "POST", headers }).pipe(Effect.timeout("2 seconds"))
          expect([r.status, yield* json(r)]).toEqual([200, { status: "stopped" }])
          yield* wait.entered.pipe(Effect.timeout("2 seconds"))
          expect(yield* sql`SELECT run_state,flow_id,stop_flow,work_held FROM threads WHERE id=${app.id}`).toEqual([
            { run_state: "running", flow_id: active.flow_id, stop_flow: active.flow_id, work_held: 0 },
          ])
          wait.release()
          yield* Fiber.join(sending)
          expect(
            yield* sql`SELECT run_state,run_reason,flow_id,stop_flow,work_held FROM threads WHERE id=${app.id}`,
          ).toEqual([
            { run_state: "idle", run_reason: "aborted_by_user", flow_id: null, stop_flow: null, work_held: 0 },
          ])
          expect(yield* messages).toStrictEqual(before)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              wait.close()
              provider.release()
            }),
          ),
        )
      }).pipe(Effect.provide(sendLayer({ provider: new ScriptedProvider([provider.step]) })))
    },
  )

  it.live(
    "a committed stop beats normal completion with queued work in storage, the sender receipt, and the execution report",
    () =>
      Effect.gen(function* () {
        const { id } = yield* open()
        const supervisor = yield* ThreadSupervisor
        const runs = yield* RunStore
        const sql = yield* SqlClient
        const wait = beforeSettlement(runs)
        yield* Effect.gen(function* () {
          const sending = yield* Effect.forkScoped(supervisor.send(id, "start"))
          const [, { flowId }, proposed, options] = yield* wait.entered
          expect(proposed).toEqual({ state: "idle", reason: "stop_on_response" })
          expect(options.continueIfQueued).toBe(true)
          const entry = { kind: "message", message: { role: "user", content: "later" } } as const
          const origin = { kind: "flow", flowId } as const
          const { queued } = yield* runs.admit(id, entry, { flowId, holder: supervisor.holderId }, origin, true)
          yield* sql`UPDATE threads SET stop_flow=flow_id WHERE id=${id} AND flow_id=${flowId}`
          wait.release()
          const delivery = yield* Fiber.join(sending)
          expect.soft(delivery.status).toMatchObject({ state: "idle", reason: "aborted_by_user" })
          expect.soft(delivery.outcome).toMatchObject({ flowId, status: "idle", reason: "aborted_by_user" })
          expect
            .soft(
              yield* sql`SELECT settled_flow,settled_state,settled_reason FROM waiting_senders WHERE seq=${queued.seq}`,
            )
            .toEqual([{ settled_flow: flowId, settled_state: "idle", settled_reason: "aborted_by_user" }])
          expect
            .soft(yield* sql`SELECT seq,disposition FROM queue WHERE thread_id=${id}`)
            .toEqual([{ seq: queued.seq, disposition: "pending" }])
          expect
            .soft(yield* sql`SELECT run_state,run_reason,stop_flow,flow_id FROM threads WHERE id=${id}`)
            .toEqual([{ run_state: "idle", run_reason: "aborted_by_user", stop_flow: null, flow_id: null }])
        }).pipe(Effect.ensuring(Effect.sync(wait.close)))
      }).pipe(
        Effect.provide(sendLayer({ provider: new ScriptedProvider([{ text: "finished" }, { text: "drained" }]) })),
      ),
  )

  it.live("a stop committed for flow A cannot cancel flow B after B takes the same thread", () => {
    const a = gatedReply("finished A")
    const b = gatedReply("finished B")
    return Effect.gen(function* () {
      const app = yield* open({ prefix: "/api" }).pipe(Effect.provideService(fromStop, true))
      const { headers } = yield* credential
      const supervisor = yield* ThreadSupervisor
      const sql = yield* SqlClient
      const active = sql<{ flow_id: string }>`SELECT flow_id FROM threads WHERE id=${app.id} AND run_state='running'`
      yield* Effect.gen(function* () {
        const first = yield* Effect.forkScoped(supervisor.send(app.id, "A"))
        yield* a.entered
        const [flowA] = yield* active
        expect.assert(flowA?.flow_id)
        const pause = afterStopCommit(sql, app.id, flowA.flow_id)
        yield* Effect.gen(function* () {
          const stop = yield* Effect.forkScoped(app.call("stop", { method: "POST", headers }))
          const early = yield* Effect.raceFirst(
            pause.committed,
            Effect.map(Fiber.join(stop), (r) => r.status),
          ).pipe(Effect.timeout("2 seconds"))
          expect(early, "stop must commit for A before answering").toBeUndefined()
          a.release()
          yield* Fiber.join(first)
          const second = yield* Effect.forkScoped(supervisor.send(app.id, "B"))
          yield* b.entered
          const [flowB] = yield* active
          expect.assert(flowB?.flow_id)
          expect(flowB.flow_id).not.toBe(flowA.flow_id)
          pause.release()
          const r = yield* Fiber.join(stop).pipe(Effect.timeout("2 seconds"))
          expect([r.status, yield* json(r)]).toEqual([200, { status: "stopped" }])
          b.release()
          expect((yield* Fiber.join(second)).outcome).toMatchObject({
            flowId: flowB.flow_id,
            status: "idle",
            reason: "stop_on_response",
          })
          expect(
            yield* sql`SELECT content FROM messages WHERE thread_id=${app.id} AND role='assistant' AND flow_id=${flowB.flow_id}`,
          ).toEqual([{ content: "finished B" }])
        }).pipe(Effect.ensuring(Effect.sync(pause.close)))
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            a.release()
            b.release()
          }),
        ),
      )
    }).pipe(Effect.provide(sendLayer({ provider: new ScriptedProvider([a.step, b.step]) })))
  })

  it.live("a stop committed between a claim and its attach cancels that flow before any provider call", () => {
    let called = false
    return Effect.gen(function* () {
      const app = yield* open({ prefix: "/api" })
      const { headers } = yield* credential
      const supervisor = yield* ThreadSupervisor
      const sql = yield* SqlClient
      const wait = beforeAttach(yield* ThreadStore)
      yield* Effect.gen(function* () {
        const sending = yield* Effect.forkScoped(supervisor.send(app.id, "start"))
        yield* wait.entered.pipe(Effect.timeout("2 seconds"))
        const r = yield* app.call("stop", { method: "POST", headers }).pipe(Effect.timeout("2 seconds"))
        expect([r.status, yield* json(r)]).toEqual([200, { status: "stopped" }])
        wait.release()
        const delivery = yield* Fiber.join(sending).pipe(Effect.timeout("2 seconds"))
        expect(called, "the stopped flow must not call the provider").toBe(false)
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "aborted_by_user" })
        expect(yield* sql`SELECT run_state,run_reason,stop_flow FROM threads WHERE id=${app.id}`).toEqual([
          { run_state: "idle", run_reason: "aborted_by_user", stop_flow: null },
        ])
      }).pipe(Effect.ensuring(Effect.sync(wait.close)))
    }).pipe(
      Effect.provide(
        sendLayer({
          provider: new ScriptedProvider([
            () => {
              called = true
              return { text: "must never arrive" }
            },
          ]),
        }),
      ),
    )
  })

  it.live("a run that termination settles after a committed stop reports aborted_by_user", () => {
    const provider = gatedReply("finished")
    return Effect.gen(function* () {
      const { id } = yield* open()
      const supervisor = yield* ThreadSupervisor
      const runs = yield* RunStore
      const sql = yield* SqlClient
      yield* Effect.gen(function* () {
        const sending = yield* Effect.forkScoped(supervisor.send(id, "start"))
        yield* provider.entered
        // Another process's stop, then its termination, settle the flow before this execution reaches its settlement.
        yield* sql`UPDATE threads SET stop_flow=flow_id WHERE id=${id}`
        yield* runs.terminate(id, external)
        provider.release()
        const { outcome } = yield* Fiber.join(sending).pipe(Effect.timeout("2 seconds"))
        expect(outcome).toMatchObject({ status: "idle", reason: "aborted_by_user" })
        expect(yield* sql`SELECT run_state,run_reason FROM threads WHERE id=${id}`).toEqual([
          { run_state: "idle", run_reason: "aborted_by_user" },
        ])
      }).pipe(Effect.ensuring(Effect.sync(provider.release)))
    }).pipe(Effect.provide(sendLayer({ provider: new ScriptedProvider([provider.step]) })))
  })
})
