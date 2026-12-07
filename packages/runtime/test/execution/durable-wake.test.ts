import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import { Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  exists,
  probe,
  queueFixtureArgs,
  setup,
  spawn,
  spindle,
  threadIn,
  touch,
  until,
} from "#runtime/test/cli/processes.ts"
import { pending, pendingWake, polls, server } from "#runtime/test/execution/durable-work-fixtures.ts"
import { row, settled } from "#runtime/test/execution/tree-fixtures.ts"

const thread = ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))

const recoverOutsideAdmission = () =>
  Effect.gen(function* () {
    const { gate, db, at } = yield* setup
    const flags = [...queueFixtureArgs, "--db", db]
    yield* touch(at("hold-model"))
    const holder = yield* spindle(gate, ["run", "assistant", "-m", "first", ...flags])
    const id = yield* threadIn(holder)
    yield* until("the live holder inside its provider", exists(at(`model-entered-${holder.pid}-1`)))
    const admit = yield* spawn(gate, probe, [
      "queue-message",
      "--thread",
      id,
      "--role",
      "user",
      "--content",
      "outside",
      ...flags,
    ])
    expect(yield* admit.exit, admit.err.join("\n")).toBe(0)
    const provider = new ScriptedProvider([{ text: "successor reply" }])
    yield* Effect.gen(function* () {
      const sql = yield* SqlClient
      yield* sql`CREATE TEMP TABLE successor_claims(flow_id TEXT)`
      yield* sql`CREATE TEMP TRIGGER count_claims AFTER UPDATE OF flow_id ON threads
            WHEN NEW.flow_id IS NOT NULL AND NEW.flow_id IS NOT OLD.flow_id
            BEGIN INSERT INTO successor_claims VALUES(NEW.flow_id); END`
      const before = yield* pending(id)
      const old = yield* row(id)
      expect(old?.flow_id).toEqual(expect.any(String))
      yield* polls
      expect((yield* row(id))?.flow_id).toBe(old?.flow_id)
      yield* holder.signal("SIGKILL")
      yield* holder.exit
      yield* polls
      yield* settled(id)
      yield* polls
      const delivered = yield* sql`SELECT role,content,flow_id FROM messages WHERE thread_id=${id} ORDER BY seq`
      const claims = yield* sql`SELECT flow_id FROM successor_claims`
      expect({ before, claims, calls: provider.requests.length, delivered, pending: yield* pending(id) }).toEqual({
        claims: [{ flow_id: expect.any(String) }],
        before: [{ wake: 1, content: "outside" }],
        calls: 1,
        pending: [],
        delivered: [
          { role: "user", content: "first", flow_id: old?.flow_id },
          { role: "user", content: "outside", flow_id: claims[0]?.flow_id },
          { role: "assistant", content: "successor reply", flow_id: delivered[1]?.flow_id },
        ],
      })
      expect(delivered[1]?.flow_id).not.toBe(old?.flow_id)
    }).pipe(Effect.provide(server(db, { provider }).pipe(Layer.provideMerge(TestClock.layer()))))
  }).pipe(Effect.scoped, Effect.provide(PlatformLive))

const parkAtCap = () => {
  const queue = defineTool({
    description: "Queue on this thread",
    execute: async (state) => {
      await state.queueMessage({ role: "user", content: "parked" })
      return ok("queued")
    },
  })
  const provider = new ScriptedProvider([{ toolCalls: [{ name: "queue", arguments: {} }] }, { text: "outside reply" }])
  return Effect.gen(function* () {
    const { id } = yield* thread
    const peer = yield* thread
    const supervisor = yield* ThreadSupervisor
    const first = yield* supervisor.send(id, "go", { stepCap: 1 })
    expect(first.status.reason).toBe("max_total_steps")
    yield* pendingWake(peer.id, "outside")
    yield* polls
    yield* settled(peer.id)
    yield* polls
    expect({
      own: yield* pending(id),
      other: yield* pending(peer.id),
      calls: provider.requests.length,
      reason: (yield* row(id))?.run_reason,
    }).toEqual({
      own: [{ wake: 0, content: "parked" }],
      other: [],
      calls: 2,
      reason: "max_total_steps",
    })
  }).pipe(Effect.provide(server(":memory:", { provider, tools: { queue } })))
}

describe("durable wake", () => {
  it.live(
    "a database poll delivers an at-rest admission behind a killed holder to exactly one successor",
    recoverOutsideAdmission,
    45000,
  )

  it.effect("a database poll starts outside work and leaves the capped flow's own queueMessage parked", parkAtCap)

  it.effect("a provider outage fails each woken admission once and suspends polling until a new admission", () => {
    const down = { reject: new Error("provider unavailable") }
    const entered = gate(),
      release = gate()
    const provider = new ScriptedProvider([
      down,
      async () => {
        entered.release()
        await release.opened
        return down
      },
    ])
    return Effect.gen(function* () {
      const { id } = yield* thread
      const state = yield* stateAtRest(id)
      const sql = yield* SqlClient
      const failure = Effect.gen(function* () {
        yield* settled(id)
        const failed = yield* row(id)
        yield* polls
        expect((yield* row(id))?.run_since).toBe(failed?.run_since)
        return { calls: provider.requests.length, state: failed?.run_state, marker: failed?.start_failed_at }
      })
      yield* pendingWake(id, "first")
      yield* polls
      const first = yield* failure
      try {
        yield* Effect.promise(() => state.queueMessage({ role: "user", content: "second" }))
        yield* Effect.promise(() => entered.opened)
        expect(yield* row(id)).toMatchObject({ run_state: "running", start_failed_at: null })
      } finally {
        release.release()
      }
      const second = yield* failure
      expect(yield* sql`SELECT content FROM messages WHERE thread_id=${id} AND role='user' ORDER BY seq`).toEqual([
        { content: "first" },
        { content: "second" },
      ])
      expect([first, second]).toEqual([1, 2].map((calls) => ({ calls, state: "failed", marker: expect.any(Number) })))
    }).pipe(Effect.provide(server(":memory:", { provider }, { retries: 0 })))
  })
})
