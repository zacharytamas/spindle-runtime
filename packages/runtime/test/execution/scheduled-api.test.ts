import { describe, expect, it } from "@effect/vitest"
import { defineEffect, defineHandler, type ThreadState } from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { attempt, project } from "#conformance/scenarios/harness.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { polls } from "#runtime/test/execution/durable-work-fixtures.ts"
import { holdingConnection } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { alarm, own, rowsOf, seedEffect, seedSchema, uuid, worker } from "#runtime/test/execution/scheduled-fixtures.ts"
import { settled } from "#runtime/test/execution/tree-fixtures.ts"

const snapshotArgs = () => {
  const received: string[][] = []
  const capture = defineEffect("Capture args", z.object({ names: z.array(z.string()) }), (_s: ThreadState, a) => {
    received.push(a.names)
  })
  return Effect.gen(function* () {
    const state = yield* own
    const input = { names: ["at call"] }
    yield* seedSchema
    const pending = yield* holdingConnection(
      Effect.sync(() => {
        const saved = state.scheduleEffect("capture", input).catch(String)
        input.names[0] = "during wait"
        return { saved }
      }),
    )
    const id = yield* Effect.promise(() => pending.saved)
    input.names.push("after resolve")
    const [row] = yield* rowsOf(state.threadId)
    expect({ row, id }).toMatchObject({
      id: expect.stringMatching(uuid),
      row: { id, name: "capture", target: "capture", flow_id: null },
    })
    expect(JSON.parse(String(row?.args))).toEqual({ names: ["at call"] })
    expect(row?.scheduled_at).toBe(row?.created_at)
    yield* polls
    yield* settled(state.threadId)
    expect(received).toEqual([["at call"]])
  }).pipe(Effect.provide(worker({ capture })))
}

const asynchronousAdmission = () => {
  const seen: string[] = []
  return Effect.gen(function* () {
    const state = yield* own
    const id = yield* Effect.promise(() => state.scheduleEffect("alarm", { label: "due" }).catch(String))
    expect({ id, seen: [...seen] }).toEqual({ id: expect.stringMatching(uuid), seen: [] })
    expect(yield* rowsOf(state.threadId)).toMatchObject([{ id, flow_id: null }])
    yield* polls
    yield* settled(state.threadId)
    expect(seen).toEqual(["due"])
  }).pipe(
    Effect.provide(
      worker({
        alarm: alarm((_s, label) => {
          seen.push(label)
        }),
      }),
    ),
  )
}

const packedNames = () => {
  const seen: string[] = []
  const base = project({ provider: new ScriptedProvider([]) })
  const pack = {
    ...base,
    packageId: "standardagent-clock",
    entryAgents: ["assistant"],
    effects: {
      alarm: alarm((_s, label) => {
        seen.push(label)
      }),
    },
  }
  const target = "standardagent-clock/alarm"
  return Effect.gen(function* () {
    const { id } = yield* createThread("standardagent-clock/assistant")
    const local = yield* stateAtRest(id)
    const global = yield* own
    yield* seedSchema
    for (const [i, name] of ["alarm", target].entries())
      expect(yield* Effect.promise(() => local.scheduleEffect(name, { label: name }, i).catch(String))).toMatch(uuid)
    expect(yield* Effect.promise(() => attempt(() => global.scheduleEffect(target, { label: "hidden" })))).toBe(
      "QueueRefused",
    )
    expect((yield* rowsOf(id)).map((r) => [r.name, r.target])).toEqual([
      ["alarm", target],
      [target, target],
    ])
    // A new identity on the same thread has a different local alarm when the old rows come due.
    yield* SqlClient.use((sql) => sql`UPDATE threads SET agent_id='assistant' WHERE id=${id}`)
    yield* polls
    yield* settled(id)
    expect(seen).toEqual(["alarm", target])
  }).pipe(
    Effect.provide(
      worker(
        {
          alarm: alarm(() => {
            seen.push("wrong global alarm")
          }),
        },
        { packages: [pack] },
      ),
    ),
  )
}

const handlerName = () => {
  const relay = defineHandler({ execute: async () => {} })
  return Effect.gen(function* () {
    const state = yield* own
    yield* seedSchema
    expect(yield* Effect.promise(() => attempt(() => state.scheduleEffect(["re", "lay"].join(""), {})))).toBe(
      "QueueRefused",
    )
    expect(yield* rowsOf(state.threadId)).toEqual([])
  }).pipe(Effect.provide(worker({}, { handlers: { relay } })))
}

const effectDispatch = () => {
  const calls: string[] = []
  const relay = defineHandler({
    execute: async () => {
      calls.push("handler")
    },
  })
  return Effect.gen(function* () {
    const state = yield* own
    yield* seedEffect(state.threadId, { name: "relay" })
    yield* polls
    yield* settled(state.threadId)
    expect(calls).toEqual(["effect"])
  }).pipe(
    Effect.provide(
      worker(
        {
          relay: alarm(() => {
            calls.push("effect")
          }),
        },
        { handlers: { relay } },
      ),
    ),
  )
}

const invalidArgs = () =>
  Effect.gen(function* () {
    const state = yield* own
    yield* seedSchema
    const bad = (label: unknown) => attempt(() => state.scheduleEffect("alarm", { label }))
    expect(yield* Effect.promise(async () => [await bad(3), await bad(3n)])).toEqual([
      "InvalidArguments",
      "ValueNotJson",
    ])
    expect(yield* rowsOf(state.threadId)).toEqual([])
  }).pipe(Effect.provide(worker()))

const secretArgs = () =>
  Effect.gen(function* () {
    const thread = yield* createThread("assistant")
    const secrets = new Set<string>()
    const { state } = yield* atRest(thread, (yield* ThreadSupervisor).control(thread.id), { learn: true, secrets })
    const marker = crypto.randomUUID()
    yield* seedSchema
    const queued = yield* holdingConnection(
      Effect.sync(() => {
        const saved = attempt(() => state.scheduleEffect("alarm", { label: marker }))
        secrets.add(marker)
        return { saved }
      }),
    )
    const early = yield* Effect.promise(() => attempt(() => state.scheduleEffect("alarm", { label: marker })))
    expect([yield* Effect.promise(() => queued.saved), early]).toEqual(["SecretInArguments", "SecretInArguments"])
    expect(yield* rowsOf(state.threadId)).toEqual([])
  }).pipe(Effect.provide(worker()))

const expiredOrigin = () =>
  Effect.gen(function* () {
    const thread = yield* createThread("assistant")
    const callback = new Callback()
    const { state } = yield* atRest(thread, (yield* ThreadSupervisor).control(thread.id), { learn: true, callback })
    yield* seedSchema
    const pending = yield* holdingConnection(
      Effect.sync(() => {
        const saved = attempt(() => state.scheduleEffect("alarm", { label: "late" }))
        callback.expire()
        return { saved }
      }),
    )
    expect(yield* Effect.promise(() => pending.saved)).toBe("HandleExpired")
    expect(yield* rowsOf(thread.id)).toEqual([])
  }).pipe(Effect.provide(worker()))

const delayUnits = () =>
  Effect.gen(function* () {
    yield* TestClock.adjust("123 millis")
    const state = yield* own
    const createdAt = yield* nowMicros
    yield* Effect.promise(async () => {
      const id = await state.scheduleEffect("alarm", { label: "later" }, 1234).catch(String)
      expect(id).toMatch(uuid)
      expect(await state.getScheduledEffects()).toEqual([
        {
          id,
          name: "alarm",
          args: { label: "later" },
          createdAt,
          scheduledAt: createdAt + 1_234_000,
        },
      ])
    })
  }).pipe(Effect.provide(worker()))

const inspectAndCancel = () =>
  Effect.gen(function* () {
    const state = yield* own
    const peer = yield* own
    const first = yield* seedEffect(state.threadId, { due: 100, created: 20 })
    const earlier = yield* seedEffect(state.threadId, { due: 100, created: 10 })
    const soon = yield* seedEffect(state.threadId, { name: "other", due: 50, created: 30 })
    const leased = yield* seedEffect(state.threadId, { flow: crypto.randomUUID() })
    const other = yield* seedEffect(peer.threadId)
    yield* Effect.promise(async () => {
      await expect(state.getScheduledEffects()).resolves.toMatchObject([{ id: soon }, { id: earlier }, { id: first }])
      expect(await state.getScheduledEffects("alarm")).toEqual(
        [earlier, first].map((id, i) => ({
          id,
          name: "alarm",
          args: { label: "original" },
          scheduledAt: 100,
          createdAt: (i + 1) * 10,
        })),
      )
      for (const [id, answer] of [
        [other, false],
        [leased, false],
        [earlier, true],
        [earlier, false],
      ] as const)
        expect(await state.removeScheduledEffect(id)).toBe(answer)
    })
    expect((yield* rowsOf(state.threadId)).map((r) => r.id)).toEqual([leased, soon, first])
    expect((yield* rowsOf(peer.threadId)).map((r) => r.id)).toEqual([other])
  }).pipe(Effect.provide(worker()))

const emptySchedule = () =>
  Effect.gen(function* () {
    const state = yield* own
    yield* Effect.promise(() => expect(state.getScheduledEffects()).resolves.toEqual([]))
    yield* seedEffect(state.threadId)
    yield* Effect.promise(() => expect(state.getScheduledEffects("absent")).resolves.toEqual([]))
  }).pipe(Effect.provide(worker()))

describe("scheduled effect admission", () => {
  it.effect("preserves nested args across the insert wait and after scheduleEffect resolves", snapshotArgs)

  it.effect("returns the UUID before the due handler starts", asynchronousAdmission)

  it.effect("resolves qualified and local spellings inside the package and keeps their qualified target", packedNames)

  it.effect("rejects a computed handler-only name when the schedule is called", handlerName)

  it.effect("dispatches an effect and never the like-named side handler", effectDispatch)

  it.effect("rejects invalid JSON and schema mismatches before inserting", invalidArgs)

  it.effect("rejects an argument classified while the scheduling transaction is waiting", secretArgs)

  it.effect("fences an endpoint schedule when its request expires during the insert wait", expiredOrigin)

  it.effect("converts the millisecond delay to epoch microseconds on the returned record", delayUnits)

  it.effect("lists unclaimed effects in time order and cancels only this thread's unclaimed rows", inspectAndCancel)

  it.effect("returns empty arrays for an empty schedule and for an unmatched name", emptySchedule)
})
