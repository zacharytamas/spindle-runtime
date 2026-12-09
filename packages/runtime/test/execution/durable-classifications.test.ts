import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Context, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import type { Registry } from "#runtime/registry/service.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { classify, family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { settled, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"
import { sealedFor } from "#runtime/test/store/env-rows.ts"

// A second supervisor over the same store, as another process on the same file.
const peer = Effect.map(Layer.build(supervisorLayer()), (context) => Context.get(context, ThreadSupervisor))

const pendingCount = (id: string) =>
  SqlClient.use((sql) =>
    Effect.map(
      sql<{ count: number }>`SELECT count(*) AS count FROM queue WHERE thread_id=${id} AND disposition='pending'`,
      ([row]) => row?.count ?? 0,
    ),
  )

// A model whose first call waits until the test releases it, and a tool whose output holds the given values.
const heldOwner = (values: readonly string[]) => {
  const entered = gate()
  const leave = gate()
  const echo = defineTool({
    description: "Report the values",
    execute: async () => ok(`echo ${values.join(" and ")}`),
  })
  const provider = new ScriptedProvider([
    async () => {
      entered.release()
      await leave.opened
      return { text: "held reply" }
    },
    { toolCalls: [{ name: "echo", arguments: {} }] },
    { text: "done" },
  ])
  return { entered, leave, provider, layer: makeLayer({ provider, tools: { echo } }) }
}

describe("M4-3b fix round 1, F1: a running owner merges each entry's classifications", () => {
  // Two peers admit while the owner's model call waits. Each classifies its own value, which only its admission knows.
  // The run the owner already holds drains both entries in one turn, then dispatches a tool whose output holds both.
  it.live("a running owner redacts values that peers classified after it claimed the thread", () => {
    const values = [`peer-one-${crypto.randomUUID()}`, `peer-two-${crypto.randomUUID()}`]
    const owner = heldOwner(values)
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const sending = yield* Effect.forkChild(ThreadSupervisor.use((s) => s.send(id, "hello")))
      yield* Effect.promise(() => owner.entered.opened)
      const other = yield* peer
      const peers = yield* Effect.forEach(
        values,
        (value) => Effect.forkChild(other.send(id, "from a peer", { secrets: new Set([value]) })),
        { concurrency: 1 },
      )
      while ((yield* pendingCount(id)) < 2) {
        yield* Effect.sleep("10 millis")
      }
      owner.leave.release()
      const delivery = yield* Fiber.join(sending)
      yield* Fiber.joinAll(peers)
      const stored = (yield* storedMessages(id)).messages
      expect({
        calls: delivery.outcome?.modelCalls.length,
        delivered: owner.provider.requests[1]?.messages.filter((m) => m.content === "from a peer").length,
        tool: stored.filter((m) => m.role === "tool").map((m) => m.content),
        leaked: values.some((value) => JSON.stringify(stored).includes(value)),
      }).toStrictEqual({ calls: 3, delivered: 2, tool: ["echo [redacted] and [redacted]"], leaked: false })
    }).pipe(Effect.scoped, Effect.provide(owner.layer))
  })
})

// A handle at rest whose live set holds value, as an endpoint's state holds what its server classified.
const handleWith = (id: string, value: string) =>
  Effect.gen(function* () {
    const thread = yield* ThreadStore.use((store) => store.getThread(id))
    const control = (yield* ThreadSupervisor).control(id)
    return (yield* atRest(thread, control, { learn: true, secrets: new Set([value]) })).state
  })
const through = (id: string, value: string, admit: (state: ThreadState) => Promise<unknown>) =>
  Effect.flatMap(handleWith(id, value), (state) => Effect.promise(() => admit(state)))

// queueTool returns before its admission commits, so the test waits for the tool's row and then for the run.
const toolStored = (id: string) =>
  Effect.gen(function* () {
    const stored = () => Effect.map(storedMessages(id), (r) => r.messages.some((m) => m.role === "tool"))
    while (!(yield* stored())) {
      yield* Effect.sleep("10 millis")
    }
    yield* settled(id)
  })

const callEcho: ScriptStep = { toolCalls: [{ name: "echo", arguments: {} }] }

describe("M4-3b fix round 1, F2: every admission seals the set its transaction used", () => {
  const echoOf = (value: string) =>
    defineTool({ description: "Report the value", execute: async () => ok(`echo ${value}`) })
  const local = (admit: (state: ThreadState) => Promise<unknown>) => (value: string) =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      yield* through(id, value, admit)
      return id
    })
  // Each kind admits to the root of a new tree, with value in the set its admission redacts with, and returns the
  // thread whose run takes the entry. That run's claim knows value only from its tree's sealed classifications.
  for (const [kind, script, admit] of [
    [
      "send",
      [callEcho, { text: "done" }],
      (value: string) =>
        Effect.gen(function* () {
          const { id } = yield* createThread("assistant")
          yield* ThreadSupervisor.use((s) => s.send(id, "go", { secrets: new Set([value]) }))
          return id
        }),
    ],
    ["queueMessage", [callEcho, { text: "done" }], local((s) => s.queueMessage({ role: "user", content: "go" }))],
    ["queueTool", [{ text: "done" }], local(async (s) => s.queueTool("echo", {}))],
    ["runAgent", [callEcho, { text: "done" }], local((s) => s.runAgent("assistant"))],
  ] as const) {
    it.live(`${kind} seals its live set, and the run that takes the entry redacts with it`, () => {
      const value = `${kind}-value-${crypto.randomUUID()}`
      return Effect.gen(function* () {
        const id = yield* admit(value)
        yield* toolStored(id)
        const stored = (yield* storedMessages(id)).messages
        expect({
          sealed: (yield* ThreadStore.use((store) => store.classified(id))).includes(value),
          tool: stored.filter((m) => m.role === "tool").map((m) => m.content),
          leaked: JSON.stringify(stored).includes(value),
        }).toStrictEqual({ sealed: true, tool: [`echo [redacted]`], leaked: false })
      }).pipe(
        Effect.provide(
          treeSetup({ byModel: { lead: { responses: script } } }, { tools: { echo: echoOf(value) } }).layer,
        ),
      )
    })
  }

  // A relayed handle's transaction reads the crossing's full set. A value the writer's tree classified after the
  // handle was taken is in that set and not in the handle's live set, and the child's run rebuilds neither.
  it.live("a relayed admission seals the full set its transaction read, and the child's run redacts with it", () => {
    const value = `relayed-value-${crypto.randomUUID()}`
    const asker = { responses: [callEcho, { text: "done" }] }
    return Effect.gen(function* () {
      const { id, ref, live } = yield* family
      const writer = yield* stateAtRest(id)
      yield* Effect.promise(() => classify(writer, value))
      yield* Effect.promise(() => live.queueMessage({ role: "user", content: "go" }))
      yield* toolStored(ref)
      const stored = (yield* storedMessages(ref)).messages
      expect({
        sealed: (yield* ThreadStore.use((store) => store.classified(ref))).includes(value),
        tool: stored.filter((m) => m.role === "tool").map((m) => m.content),
        leaked: JSON.stringify(stored).includes(value),
      }).toStrictEqual({ sealed: true, tool: [`echo [redacted]`], leaked: false })
    }).pipe(Effect.provide(treeSetup({ byModel: { asker } }, { tools: { echo: echoOf(value) } }).layer))
  })
})

describe("M4-3b fix round 1, F9: a failed classification read settles the claim it followed", () => {
  const runState = (id: string) =>
    SqlClient.use((sql) =>
      Effect.map(sql<{ run_state: string }>`SELECT run_state FROM threads WHERE id=${id}`, ([row]) => row?.run_state),
    )
  const unreadable = (id: string) => SqlClient.use((sql) => sql`UPDATE threads SET classified='v1.AAAA' WHERE id=${id}`)
  const echo = defineTool({ description: "Report", execute: async () => ok("echo") })

  type Claiming = (id: string) => Effect.Effect<unknown, unknown, Registry | Stores | ThreadSupervisor>
  const claims: readonly (readonly [string, Claiming])[] = [
    ["a send's claim", (id) => ThreadSupervisor.use((s) => s.send(id, "go"))],
    [
      "a direct tool's claim",
      (id) => Effect.flatMap(stateAtRest(id), (state) => Effect.promise(() => state.invokeTool("echo", {}))),
    ],
  ]
  for (const [path, claim] of claims) {
    it.effect(`${path} leaves no running claim when its tree's classifications do not open`, () =>
      Effect.gen(function* () {
        const { id } = yield* createThread("assistant")
        yield* unreadable(id)
        const exit = yield* Effect.exit(claim(id))
        expect({ failed: exit._tag === "Failure", state: yield* runState(id) }).toStrictEqual({
          failed: true,
          state: "failed",
        })
      }).pipe(Effect.provide(treeSetup({}, { tools: { echo } }).layer)),
    )
  }
})

describe("M4-3b fix round 1, F4: a thread_env envelope never opens as a tree's classifications", () => {
  // The name an earlier build bound the classifications to. A thread_env row may hold it, so its envelope must not open.
  it.effect("a root refuses classifications sealed as the thread_env row that bears the old reserved name", () =>
    Effect.gen(function* () {
      const { id } = yield* ThreadStore.use((s) => s.createThread({ agentId: "assistant" }))
      const sql = yield* SqlClient
      const forged = yield* sealedFor(sql, id, "\u0000classified", JSON.stringify(["forged"]))
      yield* sql`UPDATE threads SET classified=${forged} WHERE id=${id}`
      const exit = yield* Effect.exit(ThreadStore.use((s) => s.classified(id)))
      expect(exit._tag).toBe("Failure")
    }).pipe(Effect.provide(inMemory)),
  )
})
