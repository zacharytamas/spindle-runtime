import { describe, expect, it } from "@effect/vitest"
import { defineEffect, defineHook } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Duration, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { settleOrphan } from "#runtime/execution/tree-work.ts"
import { Registry } from "#runtime/registry/service.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { pending, polls } from "#runtime/test/execution/durable-work-fixtures.ts"
import { alarm, own, rowsOf, seedEffect, warnings, worker } from "#runtime/test/execution/scheduled-fixtures.ts"
import { row, seedChild, settled } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

// The idle child has no ordinary start obligation. Make initialization pending inside the alarm claim,
// so initialization runs on that very flow regardless of which kind of work the worker considers first.
const initializeOnClaim = Effect.fn(function* initializeOnClaim(root: string) {
  const child = (yield* seedChild(root, "assistant")).id
  const sql = yield* SqlClient
  yield* sql`UPDATE threads SET initialized_at=1 WHERE id=${child}`
  const id = yield* seedEffect(child)
  yield* sql`CREATE TEMP TRIGGER initialize_alarm AFTER UPDATE OF flow_id ON effects
    WHEN NEW.flow_id IS NOT NULL BEGIN UPDATE threads SET initialized_at=NULL WHERE id=NEW.thread_id; END`
  return { id, child }
})

const earlyEnd = (ending: "orderly exit" | "initialization failure") => {
  const leave = gate()
  const attempts: (string | undefined)[] = []
  const initializers: string[] = []
  let retry = false
  const init = defineHook({
    id: "alarm_init",
    hook: "after_thread_created",
    execute: async (s) => {
      if (s.execution === null) {
        return
      }
      initializers.push(s.execution.flowId)
      if (!retry) {
        await leave.opened
        if (ending === "initialization failure") {
          throw new Error("initializer failed")
        }
      }
    },
  })
  return Effect.gen(function* earlyEnd() {
    const root = yield* own
    const { id, child } = yield* initializeOnClaim(root.threadId)
    const supervisor = yield* ThreadSupervisor
    yield* TestClock.adjust("250 millis")
    const [claimed] = yield* rowsOf(child)
    const during = { initializers: [...initializers], flow: claimed?.flow_id, attempts: [...attempts] }
    const cancelled = ending === "orderly exit" ? yield* supervisor.abortAll(true) : false
    leave.release()
    yield* settled(child)
    const after = { state: (yield* row(child))?.run_state, rows: yield* rowsOf(child), attempts: [...attempts] }
    retry = true
    yield* polls
    yield* settled(child)
    yield* polls
    expect({ during, cancelled, after, attempts }).toMatchObject({
      during: { initializers: [expect.any(String)], flow: during.initializers[0], attempts: [] },
      cancelled: ending === "orderly exit",
      after: { state: ending === "orderly exit" ? "idle" : "failed", rows: [{ id, flow_id: null }], attempts: [] },
      attempts: [expect.any(String)],
    })
    expect(attempts[0]).not.toBe(claimed?.flow_id)
    expect(yield* rowsOf(child)).toStrictEqual([])
  }).pipe(
    Effect.ensuring(Effect.sync(leave.release)),
    Effect.provide(
      worker(
        {
          alarm: alarm((s) => {
            attempts.push(s.execution?.flowId)
          }),
        },
        { hooks: [init], agent: { hooks: ["alarm_init"] } }
      )
    )
  )
}

const orphanClaim = () => {
  const attempts: (string | undefined)[] = []
  return Effect.gen(function* orphanClaim() {
    const state = yield* own
    const thread = state.threadId
    const supervisor = yield* ThreadSupervisor
    const runs = yield* RunStore
    const flowId = crypto.randomUUID()
    yield* runs.claimDirect(thread, { holder: supervisor.holderId, flowId })
    const id = yield* seedEffect(thread, { flow: flowId })
    // Hold takeover, but leave orphan settlement enabled so the released state is observable.
    yield* runs.holdTrees([thread])
    yield* polls
    expect(yield* row(thread)).toMatchObject({ run_state: "failed", run_reason: "execution_lost" })
    expect(yield* rowsOf(thread)).toMatchObject([{ id, flow_id: null }])
    yield* SqlClient.use((sql) => sql`UPDATE threads SET work_held=0 WHERE id=${thread}`)
    yield* polls
    yield* settled(thread)
    yield* polls
    expect(attempts).toStrictEqual([expect.any(String)])
    expect(attempts[0]).not.toBe(flowId)
    expect(yield* rowsOf(thread)).toStrictEqual([])
  }).pipe(
    Effect.provide(
      worker({
        alarm: alarm((s) => {
          attempts.push(s.execution?.flowId)
        }),
      })
    )
  )
}

const changedDefinition = (change: "target removed" | "schema changed") => {
  const logs: string[] = []
  const calls: string[] = []
  const marker = crypto.randomUUID()
  return withDatabaseFile((filename) =>
    Effect.gen(function* changedDefinition() {
      const thread = yield* Effect.gen(function* thread() {
        const s = yield* own
        const registry = yield* Registry
        expect(registry.resolve("effect", "alarm", { type: "global" })._tag).toBe("Found")
        yield* seedEffect(s.threadId, { args: { label: marker } })
        return s.threadId
      }).pipe(Effect.provide(worker({ alarm: alarm() }, {}, { filename })))
      const different = defineEffect("Changed", z.object({ label: z.number() }), () => {
        calls.push("wrong schema")
      })
      yield* Effect.gen(function* changedDefinition() {
        const s = yield* ThreadSupervisor
        s.control(thread)
        yield* polls
        yield* settled(thread)
        yield* polls
        expect({ rows: yield* rowsOf(thread), calls, logs }).toStrictEqual({
          rows: [],
          calls: [],
          logs: [
            change === "target removed"
              ? "Effect alarm is no longer defined."
              : "Effect alarm has invalid stored arguments.",
          ],
        })
      }).pipe(
        Effect.provide(
          worker(change === "target removed" ? {} : { alarm: different }, {}, { filename }).pipe(
            Layer.provideMerge(warnings(logs))
          )
        )
      )
    })
  )
}

const throwingEffect = () => {
  const calls: string[] = []
  const logs: string[] = []
  const marker = crypto.randomUUID()
  const bad = alarm((_s: ThreadState, label: string) => {
    calls.push(label)
    throw new Error(marker)
  })
  return Effect.gen(function* throwingEffect() {
    const { threadId } = yield* own
    yield* seedEffect(threadId)
    yield* polls
    yield* settled(threadId)
    yield* polls
    expect({ rows: yield* rowsOf(threadId), calls, logs }).toStrictEqual({
      rows: [],
      calls: ["original"],
      logs: ["Effect alarm threw."],
    })
  }).pipe(Effect.provide(worker({ alarm: bad }).pipe(Layer.provideMerge(warnings(logs)))))
}

// Fix round 1, F9: an initializer that always fails ends the effect's attempts at the bound. The row is deleted with one
// warning, the parent hears of the failed start once, and the quiet check stops counting the child.
const failingInitializer = () => {
  let starts = 0
  let calls = 0
  const logs: string[] = []
  const broken = defineHook({
    id: "broken",
    hook: "after_thread_created",
    execute: async (s) => {
      if (s.execution === null) {
        return
      }
      starts++
      throw new Error("missing prerequisite")
    },
  })
  return Effect.gen(function* failingInitializer() {
    const root = yield* own
    const child = (yield* seedChild(root.threadId, "assistant")).id
    yield* seedEffect(child)
    yield* TestClock.adjust("10 seconds")
    const bounded = starts
    yield* TestClock.adjust("10 seconds")
    const { messages } = yield* storedMessages(root.threadId)
    const queued = yield* pending(root.threadId)
    const notices = [...messages.map((m) => m.content), ...queued.map((q) => q.content)].filter((text) =>
      String(text).includes("failed to start")
    )
    expect({
      starts,
      calls,
      notices: notices.length,
      rows: yield* rowsOf(child),
      waiting: (yield* RunStore.use((s) => s.subtreeBusy(child))).waiting,
      logs: logs.filter((line) => line.startsWith("Effect ")),
    }).toStrictEqual({
      starts: bounded,
      calls: 0,
      notices: 1,
      rows: [],
      waiting: 0,
      logs: ["Effect alarm was given up after 5 attempts."],
    })
    // The child's own start obligation fails once, then each of the effect's five claims initializes again.
    expect(starts).toBe(6)
  }).pipe(
    Effect.provide(
      worker(
        {
          alarm: alarm(() => {
            calls++
          }),
        },
        { agent: { hooks: ["broken"] }, hooks: [broken] }
      ).pipe(Layer.provideMerge(warnings(logs)))
    )
  )
}

// Fix round 1, F10: the effect's timeout covers validating its stored arguments, so a validator that outlasts it ends the
// attempt with the timeout warning and the handler never starts, even once the validator returns.
const validationDeadline = () => {
  const held = gate()
  let checks = 0
  let calls = 0
  const logs: string[] = []
  const label = z.string().refine(async () => {
    checks++
    if (checks > 1) {
      await held.opened
    }
    return true
  })
  const slow = defineEffect("Validate slowly", z.object({ label }), () => {
    calls++
  })
  return Effect.gen(function* validationDeadline() {
    const state = yield* own
    yield* Effect.promise(() => state.scheduleEffect("slow", { label: "ok" }))
    yield* polls
    yield* settled(state.threadId)
    const before = { checks, calls, rows: yield* rowsOf(state.threadId), logs: [...logs] }
    held.release()
    yield* polls
    expect({ before, calls }).toStrictEqual({
      before: { checks: 2, calls: 0, rows: [], logs: ["Effect slow timed out."] },
      calls: 0,
    })
    expect(yield* row(state.threadId)).toMatchObject({ run_state: "idle", run_reason: "effect" })
  }).pipe(
    Effect.ensuring(Effect.sync(held.release)),
    Effect.provide(
      worker({ slow }, {}, { toolTimeout: () => Duration.millis(20) }).pipe(Layer.provideMerge(warnings(logs)))
    )
  )
}

// Fix round 2, F8 and F9: a row on its fifth claim, which the next settlement gives up.
const lastClaim = Effect.fn(function* lastClaim(thread: string, name: string) {
  const id = yield* seedEffect(thread, { name })
  yield* SqlClient.use((sql) => sql`UPDATE effects SET attempts=4 WHERE id=${id}`)
  const flowId = crypto.randomUUID()
  const holder = (yield* ThreadSupervisor).holderId
  expect(yield* RunStore.use((s) => s.claimEffect(thread, { holder, flowId }))).toBeDefined()
  return { id, flowId }
})

const settleLost = (thread: string, flowId: string) => Effect.flatMap(RunStore, (s) => settleOrphan(s, thread, flowId))

// Fix round 2, F8: a settlement with no run behind it gives the effect up with a warning redacted with what its tree's
// admissions sealed.
const sealedGiveUp = () => {
  const logs: string[] = []
  return Effect.gen(function* sealedGiveUp() {
    const { threadId } = yield* own
    const sealed = crypto.randomUUID()
    const { flowId } = yield* lastClaim(threadId, `${sealed}_job`)
    yield* ThreadStore.use((s) => s.classify(threadId, new Set([sealed])))
    yield* settleLost(threadId, flowId)
    expect({ rows: yield* rowsOf(threadId), logs }).toStrictEqual({
      rows: [],
      logs: ["Effect [redacted]_job was given up after 5 attempts."],
    })
  }).pipe(Effect.provide(worker().pipe(Layer.provideMerge(warnings(logs)))))
}

// Fix round 2, F9: a settlement that rolls back gives nothing up and logs nothing. The retry that commits logs once.
const rolledBackGiveUp = () => {
  const logs: string[] = []
  return Effect.gen(function* rolledBackGiveUp() {
    const { threadId } = yield* own
    const sql = yield* SqlClient
    const { id, flowId } = yield* lastClaim(threadId, "alarm")
    yield* sql`CREATE TEMP TRIGGER fail_settlement BEFORE UPDATE OF run_state ON threads
      WHEN NEW.run_state <> 'running' BEGIN SELECT RAISE(ABORT, 'rolled back'); END`
    expect((yield* Effect.exit(settleLost(threadId, flowId)))._tag).toBe("Failure")
    expect({ rows: yield* rowsOf(threadId), logs }).toMatchObject({ rows: [{ id, flow_id: flowId }], logs: [] })
    yield* sql`DROP TRIGGER fail_settlement`
    yield* settleLost(threadId, flowId)
    expect({ rows: yield* rowsOf(threadId), logs }).toStrictEqual({
      rows: [],
      logs: ["Effect alarm was given up after 5 attempts."],
    })
  }).pipe(Effect.provide(worker().pipe(Layer.provideMerge(warnings(logs)))))
}

// Fix round 3, F5: a settlement and a claim read their thread's rows by flow, so far-future alarms are never scanned.
const indexedByFlow = () =>
  Effect.gen(function* indexedByFlow() {
    const sql = yield* SqlClient
    const plans = yield* Effect.forEach(
      [
        "DELETE FROM effects WHERE thread_id = ? AND flow_id = ? AND attempts >= ?",
        "UPDATE effects SET flow_id = NULL WHERE thread_id = ? AND flow_id = ?",
        "SELECT id FROM effects WHERE thread_id = ? AND flow_id IS NULL AND scheduled_at <= ? ORDER BY scheduled_at, created_at LIMIT 1",
      ],
      (text) =>
        sql.unsafe<{ detail: string }>(
          `EXPLAIN QUERY PLAN ${text}`,
          Array.from(text.matchAll(/\?/g), () => null)
        ),
      { concurrency: 1 }
    )
    expect(plans.map((plan) => plan.map((step) => step.detail).join(" | "))).toStrictEqual([
      expect.stringMatching(/USING INDEX effects_thread \(thread_id=\? AND flow_id=\?\)/),
      expect.stringMatching(/USING INDEX effects_thread \(thread_id=\? AND flow_id=\?\)/),
      expect.stringMatching(
        /^SEARCH effects USING INDEX effects_thread \(thread_id=\? AND flow_id=\? AND scheduled_at<\?\)$/
      ),
    ])
  }).pipe(Effect.provide(worker()))

// Fix round 3, F4: a nested settlement that rolls back inside a transaction that commits gives nothing up and logs
// nothing. The retry that commits logs once.
const nestedRollback = () => {
  const logs: string[] = []
  return Effect.gen(function* nestedRollback() {
    const { threadId } = yield* own
    const sql = yield* SqlClient
    const { id, flowId } = yield* lastClaim(threadId, "alarm")
    yield* sql`CREATE TEMP TRIGGER fail_settlement BEFORE UPDATE OF run_state ON threads
      WHEN NEW.run_state <> 'running' BEGIN SELECT RAISE(ABORT, 'rolled back'); END`
    const inner = yield* ThreadStore.use((s) => s.transaction(Effect.exit(settleLost(threadId, flowId))))
    expect(inner._tag).toBe("Failure")
    expect({ rows: yield* rowsOf(threadId), logs }).toMatchObject({ rows: [{ id, flow_id: flowId }], logs: [] })
    yield* sql`DROP TRIGGER fail_settlement`
    yield* settleLost(threadId, flowId)
    expect(logs).toStrictEqual(["Effect alarm was given up after 5 attempts."])
  }).pipe(Effect.provide(worker().pipe(Layer.provideMerge(warnings(logs)))))
}

// Fix round 3 recheck: a sibling savepoint that fails after a settlement committed its own leaves that settlement's
// warning, which is logged once the outer transaction commits.
const failedSibling = () => {
  const logs: string[] = []
  return Effect.gen(function* failedSibling() {
    const { threadId } = yield* own
    const { flowId } = yield* lastClaim(threadId, "alarm")
    const threads = yield* ThreadStore
    const sibling = threads.transaction(Effect.fail("sibling failed"))
    // The settlement's savepoint yields before it settles, so the sibling starts while that savepoint is open and waits.
    const settlement = threads.transaction(Effect.andThen(Effect.yieldNow, settleLost(threadId, flowId)))
    yield* threads.transaction(Effect.all([settlement, Effect.exit(sibling)], { concurrency: "unbounded" }))
    expect({ rows: yield* rowsOf(threadId), logs }).toStrictEqual({
      rows: [],
      logs: ["Effect alarm was given up after 5 attempts."],
    })
  }).pipe(Effect.provide(worker().pipe(Layer.provideMerge(warnings(logs)))))
}

// Bugbot on 93a9d99c, the operator's call: a receipt whose flow no longer holds the row consumes nothing, and its failure
// says why and is stale, so it is logged at Info rather than as a warning.
const staleReceipt = () =>
  Effect.gen(function* staleReceipt() {
    const { threadId } = yield* own
    const id = yield* seedEffect(threadId)
    const flowId = crypto.randomUUID()
    const holder = (yield* ThreadSupervisor).holderId
    expect(yield* RunStore.use((s) => s.claimEffect(threadId, { holder, flowId }))).toBeDefined()
    const none = { values: new Set<string>(), names: new Set<string>() }
    const receipt = (flow: string) =>
      RunStore.use((s) => s.effectReceipt(threadId, id, flow, none, "Effect alarm threw."))
    expect(yield* receipt(crypto.randomUUID())).toStrictEqual({
      text: "Effect alarm threw. Its row was already removed or claimed by another run.",
      stale: true,
    })
    expect(yield* rowsOf(threadId)).toMatchObject([{ id, flow_id: flowId }])
    expect(yield* receipt(flowId)).toStrictEqual({ text: "Effect alarm threw.", stale: false })
    expect(yield* rowsOf(threadId)).toStrictEqual([])
  }).pipe(Effect.provide(worker()))

describe("scheduled effect settlement", () => {
  it.effect("a settlement and a claim search their thread's effects by flow", indexedByFlow)

  for (const ending of ["orderly exit", "initialization failure"] as const) {
    it.effect(`${ending} before the handler releases its claim for one later attempt`, () => earlyEnd(ending))
  }

  it.effect("the orphan poll releases an unattached claim and later runs the same row once", orphanClaim)

  for (const change of ["target removed", "schema changed"] as const) {
    it.effect(
      `discards a persisted effect once with a fixed warning after its ${change === "target removed" ? "target disappears" : "schema changes"}`,
      () => changedDefinition(change)
    )
  }

  it.effect("a throwing handler is attempted once and emits only its fixed warning", throwingEffect)

  it.effect(
    "an initializer that always fails gives the effect up at its bound and notifies the parent once",
    failingInitializer
  )

  it.effect("the effect's timeout covers validating its stored arguments", validationDeadline)

  it.effect("a settlement with no run redacts its give-up warning with the tree's classifications", sealedGiveUp)

  it.effect("a settlement that rolls back logs no give-up warning until one commits", rolledBackGiveUp)

  it.effect("a nested settlement that rolls back inside a committed transaction logs nothing", nestedRollback)

  it.effect("a failed sibling savepoint keeps a committed settlement's warning", failedSibling)

  it.effect("a receipt whose flow no longer holds the row consumes nothing and is stale", staleReceipt)
})
