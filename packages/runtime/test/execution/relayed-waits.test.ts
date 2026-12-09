import { expect, it } from "@effect/vitest"
import { defineAgent, defineHandler, defineHook, defineTool } from "@standardagents/spec"
import type { ThreadState, ToolResult } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import type { ExtendedSetup } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const blocking = (agent: string) => ({
  agent,
  blocking: true,
  maxInstances: 1,
  parentCommunication: "explicit" as const,
})
const create = (state: ThreadState, agent: string) =>
  state.invokeTool("subagent_create", { agent, name: "continue", arguments: { topic: "continued" } })
const parentOf = async (s: ThreadState) => {
  const p = await s.getParentThread()
  expect.assert(p)
  return p
}
const waits = SqlClient.use(
  (sql) => sql<{ child: string; origin_flow: string }>`SELECT child,origin_flow FROM subagent_waits`,
)
const bindSingleton = (id: string) =>
  SqlClient.use((sql) => sql`UPDATE subagents SET blocking=1,parent_communication='explicit' WHERE reference=${id}`)

const handlers = (
  ask: ReturnType<typeof defineHandler<ThreadState>>,
  answer: ReturnType<typeof defineHandler<ThreadState>>,
  extra: Partial<ExtendedSetup> = {},
) => {
  const { setup } = treeSetup(
    {},
    { handlers: { ask, answer }, side: { subagents: [blocking("asker"), blocking("notes")] }, ...extra },
  )
  return {
    ...setup,
    agents: (setup.agents ?? []).map((agent) => {
      if (agent.name === "asker") {
        return defineAgent({ ...agent, sideA: { handler: "ask", subagents: [blocking("asker")] } })
      }
      if (agent.name === "notes") {
        return defineAgent({ ...agent, sideA: { handler: "answer" } })
      }
      return agent
    }),
  }
}

for (const same of [true, false]) {
  const title = same
    ? "C34: a child's blocking continuation of itself is refused without an admission or wait"
    : "C34: the same blocking continuation of an independent child waits and returns its answer"

  it.effect(title, () => {
    const entered = gate()
    const release = gate()
    let result: ToolResult | undefined
    const handle = defineHandler({
      execute: async (s, m) => {
        if (m.content === "go") {
          result = await create(await parentOf(s), "asker").catch((error) => ({
            status: "error" as const,
            error: String(error),
          }))
        } else {
          entered.release()
          await release.opened
          await s.stopSession({ result: "answered" })
        }
      },
    })
    return Effect.gen(function* () {
      const { id, ref } = yield* family
      yield* bindSingleton(ref)
      const sql = yield* SqlClient
      const sibling = (yield* seedChild(id)).id
      yield* ThreadStore.use((store) => store.setAgent(sibling, "notes", {}, external, null))
      yield* sql`UPDATE subagents SET relationship='notes',agent='notes',blocking=1,parent_communication='explicit' WHERE reference=${sibling}`
      const caller = same ? ref : sibling
      const admissions = yield* recordAdmissions
      const run = yield* Effect.forkScoped(sendMessage(caller, "go"))
      try {
        while (!run.pollUnsafe() && (yield* waits).length === 0) {
          if (result) {
            break
          }
          yield* Effect.yieldNow
        }
        if (same) {
          expect(yield* waits).toStrictEqual([])
          expect(result).toMatchObject({
            status: "error",
            error_code: "subagent_wait_cycle",
            error: expect.stringContaining(ref),
          })
          expect(result?.error).toMatch(/wait/iu)
          expect((yield* admissions(ref)).map((r) => JSON.parse(r.payload).content)).toStrictEqual(["go"])
        } else {
          expect(yield* waits, JSON.stringify(result)).toEqual([{ child: ref, origin_flow: (yield* row(id))?.flow_id }])
          const [wait] = yield* sql<{ waiters: string }>`SELECT waiters FROM subagent_waits`
          expect(JSON.parse(wait?.waiters ?? "null")).toContain((yield* row(caller))?.flow_id)
          yield* Effect.promise(() => entered.opened)
          release.release()
          yield* Fiber.join(run)
          expect(result).toMatchObject({ status: "success", result: "answered" })
          expect(yield* waits).toStrictEqual([])
        }
      } finally {
        release.release()
        if (same && !result && !run.pollUnsafe()) {
          yield* ThreadSupervisor.use((s) => s.abort(id))
        }
      }
    }).pipe(Effect.provide(makeLayer(handlers(handle, handle))))
  })
}

it.effect(
  "C34: a grandchild on a second supervisor cannot close a cycle through an unanswered wait",
  () =>
    withDatabaseFile((filename) => {
      const grandEntered = gate()
      const continueGrand = gate()
      const finish = gate()
      let delegated: ToolResult | undefined
      let grandId = ""
      let refusal: ToolResult | undefined
      const ask = defineHandler({
        execute: async (s, m) => {
          if (m.content === "delegate") {
            delegated = await create(s, "asker")
          } else if (m.content === "peer") {
            grandEntered.release()
            await continueGrand.opened
            const root = await parentOf(await parentOf(s))
            refusal = await create(root, "asker").catch((error) => ({ status: "error" as const, error: String(error) }))
            await finish.opened
          } else if (s.threadId === grandId) {
            await s.stopSession({ result: "completed grandchild" })
          }
        },
      })
      const setup = handlers(ask, ask)
      const primary = makeLayer(setup, { filename })
      const peer = makeLayer(setup, { filename })
      return Effect.gen(function* () {
        const { id, ref } = yield* family
        grandId = (yield* seedChild(ref)).id
        for (const target of [ref, grandId]) {
          yield* bindSingleton(target)
        }
        const peerServices = yield* Layer.build(peer)
        const peerRun = yield* Effect.forkScoped(sendMessage(grandId, "peer").pipe(Effect.provideContext(peerServices)))
        yield* Effect.raceFirst(
          Effect.promise(() => grandEntered.opened),
          Fiber.join(peerRun),
        )
        const local = yield* Effect.forkScoped(sendMessage(ref, "delegate"))
        try {
          while (!(yield* waits).length && !local.pollUnsafe()) {
            yield* Effect.yieldNow
          }
          const existing = yield* waits
          expect(existing).toEqual([{ child: grandId, origin_flow: (yield* row(ref))?.flow_id }])
          continueGrand.release()
          while (!peerRun.pollUnsafe() && (yield* waits).length === 1) {
            if (refusal) {
              break
            }
            yield* Effect.yieldNow
          }
          expect(yield* waits).toStrictEqual(existing)
          expect(refusal).toMatchObject({
            status: "error",
            error_code: "subagent_wait_cycle",
            error: expect.stringContaining(ref),
          })
          const sql = yield* SqlClient
          expect(yield* sql`SELECT seq FROM queue WHERE thread_id=${ref}`).toStrictEqual([])
        } finally {
          continueGrand.release()
          finish.release()
          if (!refusal) {
            yield* ThreadSupervisor.use((s) => s.abort(id)).pipe(Effect.provideContext(peerServices))
          }
        }
        yield* Fiber.join(peerRun)
        yield* TestClock.adjust("250 millis")
        yield* Fiber.join(local)
        expect(delegated).toMatchObject({ status: "success", result: "completed grandchild" })
        expect(yield* waits).toStrictEqual([])
      }).pipe(Effect.provide(primary))
    }),
  15_000,
)

it.effect("C29: abort of a caller removes the blocking wait owned by the child's direct run", () => {
  const entered = gate()
  const release = gate()
  const answer = defineHandler({
    execute: async (s) => {
      entered.release()
      await release.opened
      await s.stopSession({ result: "closed" })
    },
  })
  const relay = defineTool({
    description: "Create a blocking grandchild",
    execute: async (s) => create(await firstChild(s), "asker"),
  })
  const setup = handlers(answer, answer, { tools: { relay } })
  return Effect.gen(function* () {
    const { id, ref, root } = yield* family
    const outer = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, outer, "blocking grandchild"))
      expect(yield* waits).toEqual([{ child: expect.any(String), origin_flow: (yield* row(ref))?.flow_id }])
      yield* ThreadSupervisor.use((s) => s.abort(id))
      // The grandchild may be cancelled as exclusively served. Its callback still owns its own lifetime.
      release.release()
      yield* Effect.promise(() => outer)
      expect(yield* waits).toStrictEqual([])
      expect(yield* row(ref)).toMatchObject({
        flow_id: null,
        run_state: "idle",
        run_reason: expect.stringMatching(/^aborted/u),
      })
    } finally {
      release.release()
    }
  }).pipe(Effect.provide(makeLayer(setup)))
})

// Fix round 1, S3: the flow that claims an initialization depends on it, so the initializing child's direct caller and
// that caller's chain are waiters of a blocking call the initialization makes. Here the grandchild's tool calls its
// uninitialized parent, whose birth hook would wait on the grandchild's own flow.
it.effect("C34: initialization cannot wait on the caller of its direct claim", () => {
  let attempts = 0
  let parentId = ""
  let receipt: ToolResult | undefined
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (s) => {
      if (s.threadId !== parentId || attempts++ > 0) {
        return
      }
      receipt = await s.invokeTool("subagent_create", { agent: "asker", name: "continue", arguments: {} })
    },
  })
  const submit = defineTool({
    description: "Ask the parent for an acknowledgement",
    execute: async (s) => (await parentOf(s)).invokeTool("ack", {}),
  })
  const ack = defineTool({ description: "Acknowledge", execute: async () => ok("received") })
  const { setup } = treeSetup({}, { hooks: [birth], tools: { submit, ack } })
  const project = {
    ...setup,
    agents: (setup.agents ?? []).map((a) =>
      a.name === "asker"
        ? defineAgent({ ...a, hooks: ["birth"], sideA: { prompt: "asker", subagents: [blocking("asker")] } })
        : a,
    ),
  }
  return Effect.gen(function* () {
    const { ref } = yield* family
    parentId = ref
    const leaf = (yield* seedChild(ref)).id
    yield* bindSingleton(leaf)
    const caller = yield* stateAtRest(leaf)
    const outer = caller.invokeTool("submit", {})
    try {
      yield* TestClock.adjust("1 millis")
      expect(attempts).toBe(1)
      expect(receipt).toMatchObject({ status: "error", error_code: "subagent_wait_cycle" })
      expect(yield* waits).toStrictEqual([])
    } finally {
      yield* ThreadSupervisor.use((s) => s.abort(ref))
      yield* Effect.promise(() => outer)
    }
    expect((yield* row(ref))?.initialized_at).toStrictEqual(expect.any(Number))
  }).pipe(Effect.provide(makeLayer(project)))
})

// Fix round 2, T3: a direct claim inherits every flow that waits on its caller, transitively. The parent's tool waits on
// a direct call to its uninitialized child, whose birth hook makes a further direct call on the grandparent. That run's
// blocking continuation of the parent would wait on the parent's own flow, so it is refused as a cycle.
it.effect("C34: a direct call an initializer makes keeps the initialization's waiters", () => {
  const entered = gate()
  let initializing = ""
  let result: ToolResult | undefined
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (state) => {
      if (state.threadId !== initializing) {
        return
      }
      const parent = await state.getParentThread()
      const grandparent = await parent?.getParentThread()
      expect.assert(grandparent)
      entered.release()
      result = await grandparent.invokeTool("subagent_create", { agent: "asker", name: "continue", arguments: {} })
    },
  })
  const relay = defineTool({
    description: "Ask child",
    execute: async (s) => (await firstChild(s)).invokeTool("answer", {}),
  })
  const answer = defineTool({ description: "Answer", execute: async () => ok("received") })
  const setup = withAgentHooks(
    treeSetup({}, { hooks: [birth], tools: { relay, answer }, side: { subagents: [blocking("asker")] } }).setup,
    { asker: ["birth"] },
  )
  return Effect.gen(function* () {
    const { id, ref, own } = yield* family
    initializing = (yield* seedChild(ref)).id
    yield* bindSingleton(ref)
    const sql = yield* SqlClient
    const pending = own.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "initialization"))
      yield* TestClock.adjust("1 millis")
      const queued = yield* sql`SELECT seq FROM queue WHERE thread_id=${ref}`
      expect({ waits: (yield* waits).length, entries: queued.length, receipt: result?.error_code }).toStrictEqual({
        waits: 0,
        entries: 0,
        receipt: "subagent_wait_cycle",
      })
    } finally {
      yield* ThreadSupervisor.use((s) => s.abort(id))
      yield* Effect.promise(() => pending)
    }
  }).pipe(Effect.provide(makeLayer(setup)))
})
