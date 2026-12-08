import { describe, expect, it } from "@effect/vitest"
import { defineEffect, defineTool, type ThreadState } from "@standardagents/spec"
import { Effect, Fiber, Layer, Tracer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { until } from "#runtime/test/cli/processes.ts"
import { pending, polls } from "#runtime/test/execution/durable-work-fixtures.ts"
import { alarm, own, rowsOf, seedEffect, seedSchema, worker } from "#runtime/test/execution/scheduled-fixtures.ts"
import { createCall, results, row, seedChild, settled } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const migration = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    expect(yield* sql`SELECT name FROM spindle_migrations WHERE migration_id=22`).toEqual([{ name: "effects" }])
    const cols = yield* sql<{ name: string }>`SELECT name FROM pragma_table_info('effects')`
    expect(cols.map((c) => c.name)).toEqual(
      expect.arrayContaining(["id", "thread_id", "name", "target", "args", "scheduled_at", "created_at", "flow_id"]),
    )
    const indexes = yield* sql<{ name: string; partial: number; ddl: string }>`SELECT l.name,l.partial,s.sql AS ddl
        FROM pragma_index_list('effects') l JOIN sqlite_schema s ON l.name=s.name WHERE s.sql IS NOT NULL`
    const keys = []
    for (const index of indexes) {
      const [column] = yield* sql`SELECT name FROM pragma_index_info(${index.name}) WHERE seqno=0`
      keys.push({ column: column?.name, partial: index.partial, ddl: index.ddl })
    }
    expect(keys).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          column: "scheduled_at",
          partial: 1,
          ddl: expect.stringMatching(/where\s+["`[]?flow_id["`\]]?\s+is\s+null/i),
        }),
        expect.objectContaining({ column: "thread_id", partial: 0 }),
      ]),
    )
  }).pipe(Effect.provide(inMemory))

const directAlarm = () => {
  const observed: unknown[] = []
  const provider = new ScriptedProvider([])
  const release = gate()
  const effect = alarm(async (state, label) => {
    observed.push({ label, thread: state.threadId, flow: state.execution?.flowId, steps: state.execution?.stepCount })
    await release.opened
  })
  return Effect.gen(function* () {
    const state = yield* own
    const id = yield* seedEffect(state.threadId)
    yield* polls
    const running = yield* row(state.threadId)
    const [lease] = yield* rowsOf(state.threadId)
    const observations = [...observed]
    release.release()
    yield* settled(state.threadId)
    expect(running).toMatchObject({ run_state: "running", flow_id: expect.any(String) })
    expect(lease).toMatchObject({ id, flow_id: running?.flow_id })
    expect(observations).toEqual([{ label: "original", thread: state.threadId, flow: running?.flow_id, steps: 0 }])
    expect(yield* row(state.threadId)).toMatchObject({ run_state: "idle", run_reason: "effect" })
    expect(yield* rowsOf(state.threadId)).toEqual([])
    expect((yield* storedMessages(state.threadId)).messages).toEqual([])
    expect(provider.requests).toHaveLength(0)
  }).pipe(Effect.ensuring(Effect.sync(release.release)), Effect.provide(worker({ alarm: effect }, { provider })))
}

const modelStep = () => {
  const entered = gate()
  const leave = gate()
  const order: string[] = []
  let admission = ""
  const hold = defineTool({
    description: "Schedule and wait",
    execute: async (s) => {
      admission = await attempt(() => s.scheduleEffect("alarm", { label: "due" }))
      entered.release()
      await leave.opened
      return ok("done")
    },
  })
  const provider = new ScriptedProvider([
    { toolCalls: [{ name: "hold", arguments: {} }] },
    () => {
      order.push("model step two")
      return { text: "completed" }
    },
  ])
  return Effect.gen(function* () {
    const state = yield* own
    const supervisor = yield* ThreadSupervisor
    yield* seedSchema
    const send = yield* Effect.forkChild(supervisor.send(state.threadId, "start"))
    yield* Effect.promise(() => entered.opened)
    const flow = (yield* row(state.threadId))?.flow_id
    yield* polls
    expect(order).toEqual([])
    const queued = yield* rowsOf(state.threadId)
    leave.release()
    expect((yield* Fiber.join(send)).outcome).toMatchObject({ flowId: flow, steps: 2 })
    yield* polls
    yield* settled(state.threadId)
    expect({ admission, queued, order }).toMatchObject({
      admission: "done",
      queued: [{ flow_id: null }],
      order: ["model step two", "alarm"],
    })
  }).pipe(
    Effect.ensuring(Effect.sync(leave.release)),
    Effect.provide(
      worker(
        {
          alarm: alarm(() => {
            order.push("alarm")
          }),
        },
        { provider, tools: { hold } },
      ),
    ),
  )
}

const busyAlarm = () => {
  const seen: Array<[string, string | undefined]> = []
  const release = gate()
  const entered = gate()
  const provider = new ScriptedProvider([
    async () => {
      entered.release()
      await release.opened
      return { text: "done" }
    },
  ])
  return Effect.gen(function* () {
    const state = yield* own
    const send = yield* Effect.forkChild(ThreadSupervisor.use((s) => s.send(state.threadId, "busy")))
    yield* Effect.promise(() => entered.opened)
    const flow = (yield* row(state.threadId))?.flow_id
    for (const [label, due] of [
      ["later", 2],
      ["first", 1],
    ] as const)
      yield* seedEffect(state.threadId, { args: { label }, due })
    yield* polls
    expect(seen).toEqual([])
    expect(yield* row(state.threadId)).toMatchObject({ flow_id: flow, run_state: "running" })
    release.release()
    yield* Fiber.join(send)
    yield* polls
    yield* settled(state.threadId)
    expect(seen.map(([label]) => label)).toEqual(["first", "later"])
    expect(new Set([flow, ...seen.map(([, f]) => f)]).size).toBe(3)
    expect(seen.every(([, f]) => typeof f === "string")).toBe(true)
    expect(provider.requests).toHaveLength(1)
  }).pipe(
    Effect.ensuring(Effect.sync(release.release)),
    Effect.provide(
      worker(
        {
          alarm: alarm((s, label) => {
            seen.push([label, s.execution?.flowId])
          }),
        },
        { provider },
      ),
    ),
  )
}

const queuedMessage = () => {
  const effectFlows: Array<string | undefined> = []
  const provider = new ScriptedProvider([{ text: "follow-up" }])
  const release = gate()
  const effect = alarm(async (s) => {
    effectFlows.push(s.execution?.flowId)
    await s.queueMessage({ role: "user", content: "from the alarm" })
    await release.opened
  })
  return Effect.gen(function* () {
    const state = yield* own
    yield* seedEffect(state.threadId)
    yield* polls
    const before = provider.requests.length
    release.release()
    yield* polls
    yield* settled(state.threadId)
    const messages = yield* SqlClient.use(
      (sql) => sql`SELECT role,content,flow_id FROM messages WHERE thread_id=${state.threadId} ORDER BY seq`,
    )
    expect({ before, after: provider.requests.length, messages }).toMatchObject({
      before: 0,
      after: 1,
      messages: [
        { role: "user", content: "from the alarm" },
        { role: "assistant", content: "follow-up" },
      ],
    })
    expect(effectFlows).toEqual([expect.any(String)])
    expect(messages[0]?.flow_id).toEqual(expect.any(String))
    expect(messages[1]?.flow_id).toBe(messages[0]?.flow_id)
    expect(messages[1]?.flow_id).not.toBe(effectFlows[0])
    expect(yield* rowsOf(state.threadId)).toEqual([])
  }).pipe(Effect.ensuring(Effect.sync(release.release)), Effect.provide(worker({ alarm: effect }, { provider })))
}

const heldTree = () => {
  const seen: string[] = []
  return Effect.gen(function* () {
    const root = yield* own
    const { id } = yield* seedChild(root.threadId, "assistant")
    yield* SqlClient.use((sql) => sql`UPDATE threads SET initialized_at=1 WHERE id=${id}`)
    yield* RunStore.use((s) => s.holdTrees([root.threadId]))
    const alarmId = yield* seedEffect(id)
    yield* polls
    expect({ seen, rows: yield* rowsOf(id) }).toMatchObject({ seen: [], rows: [{ id: alarmId, flow_id: null }] })
    yield* ThreadSupervisor.use((s) => s.send(root.threadId, "resume"))
    yield* polls
    yield* settled(id)
    expect(seen).toEqual([id])
  }).pipe(
    Effect.provide(
      worker(
        {
          alarm: alarm((s) => {
            seen.push(s.threadId)
          }),
        },
        { provider: new ScriptedProvider([{ text: "resumed" }]) },
      ),
    ),
  )
}

const terminatedTree = () => {
  const seen: string[] = []
  return Effect.gen(function* () {
    const root = yield* own
    const other = yield* own
    const { id } = yield* seedChild(root.threadId, "assistant")
    for (const thread of [root.threadId, id, other.threadId]) yield* seedEffect(thread)
    yield* Effect.promise(() => root.terminate())
    const remaining = [...(yield* rowsOf(root.threadId)), ...(yield* rowsOf(id))]
    yield* polls
    yield* settled(other.threadId)
    expect({ remaining, seen }).toEqual({ remaining: [], seen: [other.threadId] })
  }).pipe(
    Effect.provide(
      worker({
        alarm: alarm((s) => {
          seen.push(s.threadId)
        }),
      }),
    ),
  )
}

const quietDeadline = () =>
  Effect.gen(function* () {
    const state = yield* own
    const busy = RunStore.use((s) => s.subtreeBusy(state.threadId))
    const now = yield* nowMicros
    yield* seedEffect(state.threadId, { due: now + 1 })
    expect((yield* busy).waiting).toBe(0)
    yield* TestClock.adjust("1 micro")
    expect((yield* busy).waiting).toBe(1)
  }).pipe(Effect.provide(worker()))

// Fix round 1, F1: an effect's own queueMessage is a start obligation that outlives its process. A nested tool holds the
// run open after the receipt, and an exit then settles it without the run's local restart.
const durableAdmission = () => {
  const entered = gate()
  const release = gate()
  const provider = new ScriptedProvider([{ text: "follow-up" }])
  const hold = defineTool({
    description: "Hold the run open",
    execute: async () => {
      entered.release()
      await release.opened
      return ok("held")
    },
  })
  const effect = alarm(async (s) => {
    await s.queueMessage({ role: "user", content: "from the alarm" })
    s.invokeTool("hold", {}).catch(() => undefined)
    await entered.opened
  })
  return Effect.gen(function* () {
    const state = yield* own
    yield* seedEffect(state.threadId)
    yield* polls
    expect(yield* rowsOf(state.threadId)).toEqual([])
    expect(yield* pending(state.threadId)).toEqual([{ wake: 1, content: "from the alarm" }])
    yield* ThreadSupervisor.use((s) => s.abortAll(true))
    release.release()
    yield* settled(state.threadId)
    expect(provider.requests).toHaveLength(0)
    yield* polls
    yield* settled(state.threadId)
    expect({ requests: provider.requests.length, pending: yield* pending(state.threadId) }).toEqual({
      requests: 1,
      pending: [],
    })
  }).pipe(
    Effect.ensuring(Effect.sync(release.release)),
    Effect.provide(worker({ alarm: effect }, { provider, tools: { hold } })),
  )
}

const blockingAsker = {
  subagents: [
    {
      agent: "asker",
      blocking: true,
      maxInstances: 1,
      initUserMessageProperty: "topic",
      parentCommunication: "explicit" as const,
    },
  ],
  stopOnResponse: true,
}

// Fix round 1, F2: a hold that commits after the due scan read a blocking child keeps that child's effect from running,
// though the stop's permit still lets the parent's wait start the child.
const holdAfterScan = () => {
  const observed = gate()
  const release = gate()
  let entered = 0
  const stores = Layer.effect(
    RunStore,
    RunStore.use((store) =>
      Effect.succeed({
        ...store,
        dueEffects: (...args: Parameters<typeof store.dueEffects>) =>
          store.dueEffects(...args).pipe(
            Effect.tap((ids) =>
              ids.length === 0
                ? Effect.void
                : Effect.promise(async () => {
                    observed.release()
                    await release.opened
                  }),
            ),
          ),
      }),
    ),
  ).pipe(Layer.provideMerge(inMemory))
  const fx = upwardSetup([{ text: "please review" }], {
    setup: {
      provider: new ScriptedProvider([{ toolCalls: [createCall("asker", "request", { topic: "task" })] }]),
      side: blockingAsker,
      effects: {
        finish_later: defineEffect("Complete", async (s: ThreadState) => {
          entered++
          await s.stopSession({ result: "effect during hold" })
        }),
      },
    },
  })
  return Effect.gen(function* () {
    const parent = yield* own
    const sql = yield* SqlClient
    yield* Effect.forkChild(sendMessage(parent.threadId, "start"))
    const parked = sql<{ id: string }>`SELECT id FROM threads
      WHERE parent_id=${parent.threadId} AND run_state='idle' AND session_due IS NOT NULL`
    yield* until(
      "the parked child",
      Effect.map(parked, (rows) => rows.length === 1),
    )
    const [child] = yield* parked
    expect.assert(child)
    const state = yield* stateAtRest(child.id)
    const id = yield* Effect.promise(() => state.scheduleEffect("finish_later", {}))
    yield* Effect.promise(() => observed.opened)
    expect(yield* ThreadSupervisor.use((s) => s.stopAll)).toBe(true)
    release.release()
    yield* Effect.sleep("1 second")
    expect({ entered, rows: yield* rowsOf(child.id), root: yield* row(parent.threadId) }).toMatchObject({
      entered: 0,
      rows: [{ id, flow_id: null }],
      root: { work_held: 1 },
    })
  }).pipe(Effect.ensuring(Effect.sync(release.release)), Effect.provide(makeLayer(fx.setup, { stores })))
}

// Fix round 1, F3: a blocking parent keeps waiting while its child's due effect can still answer it.
const dueAnswer = () => {
  let completed = 0
  const fx = upwardSetup([calls("schedule")], {
    tools: {
      schedule: fnTool(async (s) => {
        await s.scheduleEffect("finish_later", {})
      }),
    },
    setup: {
      side: blockingAsker,
      provider: new ScriptedProvider([{ toolCalls: [createCall("asker", "request", { topic: "task" })] }]),
      effects: {
        finish_later: defineEffect("Return the result", async (s: ThreadState) => {
          await s.stopSession({ result: "real answer" })
          completed++
        }),
      },
    },
  })
  return Effect.gen(function* () {
    const parent = yield* own
    // The stall check runs as the child settles, before the next poll can claim the effect.
    yield* sendMessage(parent.threadId, "start", { stepCap: 1 })
    const [answer] = yield* results(parent.threadId)
    expect({ completed, answer }).toMatchObject({ completed: 1, answer: { content: "real answer" } })
  }).pipe(Effect.provide(makeLayer(fx.setup)))
}

// Fix round 1, F12: a tree's due scan starts from the partial due index and walks no thread of the tree, so its cost
// follows the due rows. The plan is SQLite's for the very statement the store ran, read from its span.
const treeScanPlan = () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    const state = yield* own
    yield* seedEffect(state.threadId)
    yield* sql`WITH RECURSIVE n(k) AS (VALUES(1) UNION ALL SELECT k+1 FROM n WHERE k<2000)
      INSERT INTO threads(id,agent_id,parent_id,root_id,arguments,created_at,initialized_at)
      SELECT 'idle-'||k,'assistant',${state.threadId},${state.threadId},'{}',0,1 FROM n`
    const spans: Array<Tracer.NativeSpan> = []
    const tracer = Tracer.make({
      span(options) {
        const span = new Tracer.NativeSpan(options)
        spans.push(span)
        return span
      },
    })
    const due = yield* RunStore.use((s) => s.dueEffects("idle-7")).pipe(Effect.provideService(Tracer.Tracer, tracer))
    const statements = spans.flatMap((span) => {
      const text = span.attributes.get("db.query.text")
      return typeof text === "string" ? [text] : []
    })
    expect({ due, statements: statements.length }).toEqual({ due: [state.threadId], statements: 1 })
    const text = String(statements[0])
    const plan = yield* sql.unsafe<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${text}`,
      Array.from(text.matchAll(/\?/g), () => null),
    )
    const details = plan.map((step) => step.detail)
    expect(details).toEqual(expect.arrayContaining([expect.stringContaining("effects_due")]))
    expect(details.filter((detail) => /\btree\b|RECURSIVE|SCAN t\b|threads_by_parent/.test(detail))).toEqual([])
  }).pipe(Effect.provide(worker()))

describe("scheduled effect worker", () => {
  it.effect("migration 0022 creates the effect record and the due and thread indexes", migration)

  it.effect("an idle alarm runs with its own zero-step flow and records the effect reason", directAlarm)

  it.effect("a due alarm leaves the running flow's next model step free", modelStep)

  it.effect("queues alarms behind a busy thread in due order on separate successor flows", busyAlarm)

  it.effect("queueMessage from the effect starts a new flow after the direct run", queuedMessage)

  it.effect("a root hold keeps its child's alarm pending until the human resumes the tree", heldTree)

  it.effect("terminate deletes the subtree's alarms and leaves an unrelated due alarm runnable", terminatedTree)

  it.effect(
    "the quiet snapshot counts the alarm at its deadline and excludes it one microsecond earlier",
    quietDeadline,
  )

  it.effect("the effect's queued message starts the thread after an exit that follows the receipt", durableAdmission)

  it.live("a hold that commits after the due scan keeps a blocking child's effect from running", holdAfterScan, 15_000)

  it.live("a blocking parent waits for the answer its child's due effect delivers", dueAnswer, 15_000)

  it.effect("a tree's due scan starts from the due index and walks none of the tree's threads", treeScanPlan)
})
