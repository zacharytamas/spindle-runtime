import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Context, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { vi } from "vitest"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { layer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread } from "#runtime/execution/trigger.ts"
import { pendingWake } from "#runtime/test/execution/durable-work-fixtures.ts"
import { seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// Observe populated strong maps across a real send. Weak maps need no cleanup. The observer
// keeps the map only in the test, and checks what the map itself still references after settlement.
const observeMaps = (wanted: (value: unknown) => boolean) => {
  const found = new Set<Map<unknown, unknown>>()
  const { set } = Map.prototype
  const spy = vi.spyOn(Map.prototype, "set").mockImplementation(function spy(this: Map<unknown, unknown>, key, value) {
    if (wanted(key) || wanted(value)) {
      found.add(this)
    }
    return set.call(this, key, value)
  })
  return {
    restore: () => spy.mockRestore(),
    retained: () => [...found].flatMap((map) => [...map].filter(([k, v]) => wanted(k) || wanted(v))).length,
  }
}

describe("server supervisor", () => {
  it.effect("releases fresh provider objects after repeatedly refused admissions", () =>
    Effect.gen(function* () {
      const supervisor = yield* ThreadSupervisor
      const { id } = yield* createThread("assistant")
      const providers = Array.from({ length: 8 }, () => new ScriptedProvider([]))
      const observed = observeMaps((v) => providers.some((p) => p === v))
      try {
        for (const provider of providers) {
          const result = yield* Effect.result(
            supervisor.send(id, "refused", { provider, admitIf: Effect.succeed(false) }),
          )
          expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "QueueRefused" } })
        }
        expect(observed.retained()).toBe(0)
      } finally {
        observed.restore()
      }
    }).pipe(Effect.provide(treeSetup().layer)),
  )

  it.effect("server sends persist explicit options without copying process defaults", () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const options = { scanScope: "database", persistDefaultSettings: false } as const
      const server = Context.get(yield* Layer.build(layer({ hookLimit: 7000 }, options)), ThreadSupervisor)
      const delivery = yield* server.send(id, "send with override", { retries: 1 })
      expect(delivery.status.state).toBe("idle")
      const [row] = yield* SqlClient.use(
        (sql) => sql<{ settings_json: string }>`SELECT settings_json FROM threads WHERE id=${id}`,
      )
      expect(JSON.parse(row?.settings_json ?? "null")).toStrictEqual({ retries: 1 })
    }).pipe(Effect.provide(treeSetup().layer)),
  )

  it.effect("drops the settled thread from strong maps after its database-scoped supervisor finishes delivery", () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const context = yield* Layer.build(layer({}, { scanScope: "database" }))
      const supervisor = Context.get(context, ThreadSupervisor)
      const observed = observeMaps((v) => v === id)
      try {
        const delivery = yield* supervisor.send(id, "finish")
        expect(delivery.status.state).toBe("idle")
        yield* supervisor.awaitQuiet(id)
        expect(observed.retained()).toBe(0)
      } finally {
        observed.restore()
      }
    }).pipe(Effect.provide(treeSetup().layer)),
  )
})

describe("peer claim settings", () => {
  it.effect("a peer claim merges the originating send's classifications before its tool stores a message", () => {
    const marker = crypto.randomUUID()
    const entered = gate()
    const resume = gate()
    const report = defineTool({
      description: "Record the marker",
      execute: async (state: ThreadState) => {
        await state.injectMessage({ role: "assistant", content: `observed ${marker}`, silent: true })
        return ok("done")
      },
    })
    const fixture = treeSetup(
      {
        byModel: {
          lead: {
            responses: [
              async () => {
                entered.release()
                await resume.opened
                return { text: "done" }
              },
            ],
          },
          asker: { responses: [{ toolCalls: [{ name: "report", arguments: {} }] }, { text: "done" }] },
        },
      },
      { tools: { report } },
    )
    return Effect.gen(function* () {
      const { id: root } = yield* createThread("assistant")
      const { id } = yield* seedChild(root)
      yield* SqlClient.use((sql) => sql`UPDATE threads SET initialized_at=1 WHERE id=${id}`)
      const sender = yield* ThreadSupervisor
      const sending = yield* Effect.forkScoped(sender.send(root, "install", { secrets: new Set([marker]) }))
      yield* Effect.promise(() => entered.opened)
      try {
        const peer = Context.get(yield* Layer.build(layer({}, { scanScope: "database" })), ThreadSupervisor)
        yield* pendingWake(id, "report")
        // Trigger the real claim in the peer before advancing the sender's own poll.
        yield* peer.control(id).wake
        yield* peer.settled(id)
        const { messages } = yield* storedMessages(id)
        expect(messages.map((m) => m.content)).toContain("observed [redacted]")
        expect(JSON.stringify(messages)).not.toContain(marker)
      } finally {
        resume.release()
      }
      yield* Fiber.join(sending)
    }).pipe(Effect.provide(fixture.layer))
  })
})
