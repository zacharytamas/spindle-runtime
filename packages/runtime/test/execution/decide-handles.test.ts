import { describe, expect, it } from "@effect/vitest"
import { decide, defineTool } from "@standardagents/spec"
import type { ThreadState, ToolResult } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { expectTypeOf, vi } from "vitest"
import { attempt, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { decideOn } from "#runtime/execution/decide.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { answer, heldFlow, optionsFor, requestFor, resting } from "#runtime/test/execution/decide-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"

const snapshot = (id: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient
    return {
      messages: yield* sql`SELECT * FROM messages WHERE thread_id=${id} ORDER BY seq`,
      queue: yield* sql`SELECT * FROM queue WHERE thread_id=${id} ORDER BY seq`,
      thread: yield* sql`SELECT * FROM threads WHERE id=${id}`,
    }
  })

const historyCheck = (state: ThreadState) =>
  Effect.gen(function* () {
    const provider = new ScriptedDecisionProvider([answer()])
    const before = yield* snapshot(state.threadId)
    expect(before.messages.length).toBeGreaterThan(0)
    expect(before.queue).toMatchObject([{ kind: "tool" }])
    expect(before.thread).toMatchObject([{ run_state: state.execution === null ? "idle" : "running" }])
    const store = yield* MessageStore
    const reads = (
      [
        "history",
        "getMessages",
        "getMessage",
        "messagesAfter",
        "messageAt",
        "latestMessageSeq",
        "revision",
        "project",
      ] as const
    ).map((method) => vi.spyOn(store, method))
    const result = yield* Effect.promise(() => attempt(() => state.decide(optionsFor(provider.factory))))
    const calls = reads.map((spy) => spy.mock.calls.length)
    for (const spy of reads) {
      spy.mockRestore()
    }
    expect(calls).toStrictEqual(reads.map(() => 0))
    expect(yield* snapshot(state.threadId)).toStrictEqual(before)
    expect({
      result,
      requests: provider.requests.map(({ request: { signal: _, ...request } }) => request),
    }).toStrictEqual({
      result: "done",
      requests: [requestFor()],
    })
  })

describe("decision handles", () => {
  it.effect(
    "the member and spec helper dispatch the same request and return the same answer on all three handles",
    () => {
      const hold = heldFlow()
      return Effect.gen(function* () {
        const { root, live } = yield* family
        const flow = yield* Effect.promise(() => hold.open(root))
        try {
          expect([root.execution, live.execution]).toStrictEqual([null, null])
          for (const [kind, state] of [
            ["flow", flow.state],
            ["at rest", root],
            ["relayed", live],
          ] as const) {
            const provider = new ScriptedDecisionProvider([answer(), answer()])
            const options = { ...optionsFor(provider.factory), context: { kind } }
            const receipts = yield* Effect.promise(() =>
              Promise.allSettled([state.decide(options), decide(state, options)]),
            )
            expect.soft(receipts, kind).toEqual([answer(), answer()].map((value) => ({ status: "fulfilled", value })))
            const requests = provider.requests.map(({ request: { signal: _, ...request } }) => request)
            const expected = { ...requestFor(), context: { kind } }
            expect.soft(requests, kind).toEqual([expected, expected])
          }
        } finally {
          flow.release()
          yield* Effect.promise(() => flow.done)
        }
      }).pipe(Effect.provide(treeSetup({}, { tools: { hold: hold.tool } }).layer))
    },
  )
})

describe("decision history", () => {
  // Fix rounds 1 and 2, F9 and rule 42: the dispatcher's types hold no message store and no run store, whose operations
  // read and advance history, so neither compiles. The type check enforces this, and a positive control keeps the
  // services from collapsing to never.
  it("gives the dispatcher no message store, no run store and no handle services by construction", () => {
    type Dispatcher = Parameters<typeof decideOn>
    type Services = Effect.Services<Parameters<Dispatcher[1]["read"]>[0]>
    expectTypeOf<MessageStore>().not.toExtend<Services>()
    expectTypeOf<RunStore>().not.toExtend<Services>()
    expectTypeOf<ThreadStore>().toExtend<Services>()
    expectTypeOf<Dispatcher[0]>().not.toHaveProperty("services")
  })

  for (const kind of ["at rest", "in a flow"] as const) {
    it.effect(`leaves history, queued tools and run state alone ${kind}`, () => {
      const hold = heldFlow()
      const chat = new ScriptedProvider([])
      const ran = vi.fn<() => Promise<ToolResult>>(async () => ok("ran"))
      const sentinel = defineTool({ description: "Observe unintended tool execution", execute: ran })
      return Effect.gen(function* () {
        const root = yield* resting
        yield* Effect.promise(() => root.injectMessage({ role: "user", content: "history-only-marker" }))
        const flow = kind === "in a flow" ? yield* Effect.promise(() => hold.open(root)) : undefined
        try {
          // A parked queue entry is already an obligation for a later trigger. Seeding it avoids waking it here.
          const runs = yield* RunStore
          yield* runs.admit(
            root.threadId,
            { kind: "tool", toolKind: "tool", toolName: "sentinel", args: {}, side: null },
            undefined,
            { kind: "external" },
          )
          yield* historyCheck(flow?.state ?? root)
          expect(ran).not.toHaveBeenCalled()
          expect(chat.requests).toStrictEqual([])
        } finally {
          flow?.release()
          if (flow) {
            yield* Effect.promise(() => flow.done)
          }
        }
      }).pipe(Effect.provide(makeLayer({ provider: chat, tools: { sentinel, hold: hold.tool } })))
    })
  }
})
