import { describe, expect, it } from "@effect/vitest"
import { defineEffect, defineHandler, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Clock, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, gate, ok, project } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, stateAtRest } from "#runtime/execution/trigger.ts"
import { nowMicros } from "#runtime/store/database.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { polls } from "#runtime/test/execution/durable-work-fixtures.ts"
import { holdingConnection } from "#runtime/test/execution/relayed-write-fixtures.ts"
import {
  alarm,
  own,
  rowsOf,
  seedEffect,
  seedSchema,
  uuid,
  warnings,
  worker,
} from "#runtime/test/execution/scheduled-fixtures.ts"
import { childHandle, seedChild, settled } from "#runtime/test/execution/tree-fixtures.ts"

const snapshotArgs = () => {
  const received: string[][] = []
  const capture = defineEffect("Capture args", z.object({ names: z.array(z.string()) }), (_s: ThreadState, a) => {
    received.push(a.names)
  })
  return Effect.gen(function* snapshotArgs() {
    const state = yield* own
    const input = { names: ["at call"] }
    yield* seedSchema
    const pending = yield* holdingConnection(
      Effect.sync(() => {
        const saved = state.scheduleEffect("capture", input).catch(String)
        input.names[0] = "during wait"
        return { saved }
      })
    )
    const id = yield* Effect.promise(() => pending.saved)
    input.names.push("after resolve")
    const [row] = yield* rowsOf(state.threadId)
    expect({ row, id }).toMatchObject({
      id: expect.stringMatching(uuid),
      row: { id, name: "capture", target: "capture", flow_id: null },
    })
    expect(JSON.parse(String(row?.args))).toStrictEqual({ names: ["at call"] })
    expect(row?.scheduled_at).toBe(row?.created_at)
    yield* polls
    yield* settled(state.threadId)
    expect(received).toStrictEqual([["at call"]])
  }).pipe(Effect.provide(worker({ capture })))
}

const asynchronousAdmission = () => {
  const seen: string[] = []
  return Effect.gen(function* asynchronousAdmission() {
    const state = yield* own
    const id = yield* Effect.promise(() => state.scheduleEffect("alarm", { label: "due" }).catch(String))
    expect({ id, seen: [...seen] }).toStrictEqual({ id: expect.stringMatching(uuid), seen: [] })
    expect(yield* rowsOf(state.threadId)).toMatchObject([{ id, flow_id: null }])
    // Fix round 1, F11: an omitted delay is zero, so the row is due at the instant it was created.
    const [row] = yield* rowsOf(state.threadId)
    expect(row?.scheduled_at).toBe(row?.created_at)
    yield* polls
    yield* settled(state.threadId)
    expect(seen).toStrictEqual(["due"])
  }).pipe(
    Effect.provide(
      worker({
        alarm: alarm((_s, label) => {
          seen.push(label)
        }),
      })
    )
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
  return Effect.gen(function* packedNames() {
    const { id } = yield* createThread("standardagent-clock/assistant")
    const local = yield* stateAtRest(id)
    const global = yield* own
    yield* seedSchema
    for (const [i, name] of ["alarm", target].entries()) {
      expect(yield* Effect.promise(() => local.scheduleEffect(name, { label: name }, i).catch(String))).toMatch(uuid)
    }
    expect(yield* Effect.promise(() => attempt(() => global.scheduleEffect(target, { label: "hidden" })))).toBe(
      "QueueRefused"
    )
    expect((yield* rowsOf(id)).map((r) => [r.name, r.target])).toStrictEqual([
      ["alarm", target],
      [target, target],
    ])
    // A new identity on the same thread has a different local alarm when the old rows come due.
    yield* SqlClient.use((sql) => sql`UPDATE threads SET agent_id='assistant' WHERE id=${id}`)
    yield* polls
    yield* settled(id)
    expect(seen).toStrictEqual(["alarm", target])
  }).pipe(
    Effect.provide(
      worker(
        {
          alarm: alarm(() => {
            seen.push("wrong global alarm")
          }),
        },
        { packages: [pack] }
      )
    )
  )
}

const handlerName = () => {
  const relay = defineHandler({ execute: async () => {} })
  return Effect.gen(function* handlerName() {
    const state = yield* own
    yield* seedSchema
    expect(yield* Effect.promise(() => attempt(() => state.scheduleEffect(["re", "lay"].join(""), {})))).toBe(
      "QueueRefused"
    )
    expect(yield* rowsOf(state.threadId)).toStrictEqual([])
  }).pipe(Effect.provide(worker({}, { handlers: { relay } })))
}

const effectDispatch = () => {
  const calls: string[] = []
  const relay = defineHandler({
    execute: async () => {
      calls.push("handler")
    },
  })
  return Effect.gen(function* effectDispatch() {
    const state = yield* own
    yield* seedEffect(state.threadId, { name: "relay" })
    yield* polls
    yield* settled(state.threadId)
    expect(calls).toStrictEqual(["effect"])
  }).pipe(
    Effect.provide(
      worker(
        {
          relay: alarm(() => {
            calls.push("effect")
          }),
        },
        { handlers: { relay } }
      )
    )
  )
}

const invalidArgs = () =>
  Effect.gen(function* invalidArgs() {
    const state = yield* own
    yield* seedSchema
    const bad = (label: unknown) => attempt(() => state.scheduleEffect("alarm", { label }))
    expect(yield* Effect.promise(async () => [await bad(3), await bad(3n)])).toStrictEqual([
      "InvalidArguments",
      "ValueNotJson",
    ])
    expect(yield* rowsOf(state.threadId)).toStrictEqual([])
  }).pipe(Effect.provide(worker()))

const secretArgs = () =>
  Effect.gen(function* secretArgs() {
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
      })
    )
    const early = yield* Effect.promise(() => attempt(() => state.scheduleEffect("alarm", { label: marker })))
    expect([yield* Effect.promise(() => queued.saved), early]).toStrictEqual(["SecretInArguments", "SecretInArguments"])
    expect(yield* rowsOf(state.threadId)).toStrictEqual([])
  }).pipe(Effect.provide(worker()))

const expiredOrigin = () =>
  Effect.gen(function* expiredOrigin() {
    const thread = yield* createThread("assistant")
    const callback = new Callback()
    const { state } = yield* atRest(thread, (yield* ThreadSupervisor).control(thread.id), { learn: true, callback })
    yield* seedSchema
    const pending = yield* holdingConnection(
      Effect.sync(() => {
        const saved = attempt(() => state.scheduleEffect("alarm", { label: "late" }))
        callback.expire()
        return { saved }
      })
    )
    expect(yield* Effect.promise(() => pending.saved)).toBe("HandleExpired")
    expect(yield* rowsOf(thread.id)).toStrictEqual([])
  }).pipe(Effect.provide(worker()))

// Fix round 3, F3: a delay whose time SQLite cannot return as a safe integer is refused, so the schedule stays readable.
const unstorableDelay = () =>
  Effect.gen(function* unstorableDelay() {
    const state = yield* own
    yield* Effect.promise(async () => {
      const id = await state.scheduleEffect("alarm", { label: "soon" }, 1000)
      await expect(attempt(() => state.scheduleEffect("alarm", { label: "far" }, 1e13))).resolves.toBe(
        "InvalidArguments"
      )
      expect((await state.getScheduledEffects()).map((effect) => effect.id)).toStrictEqual([id])
    })
  }).pipe(Effect.provide(worker()))

const delayUnits = () =>
  Effect.gen(function* delayUnits() {
    yield* TestClock.adjust("123 millis")
    const state = yield* own
    const createdAt = yield* nowMicros
    yield* Effect.promise(async () => {
      const id = await state.scheduleEffect("alarm", { label: "later" }, 1234).catch(String)
      expect(id).toMatch(uuid)
      // Fix round 1, F11: the omitted delay is zero milliseconds.
      const now = await state.scheduleEffect("alarm", { label: "now" }).catch(String)
      await expect(state.getScheduledEffects()).resolves.toStrictEqual([
        { id: now, name: "alarm", args: { label: "now" }, createdAt, scheduledAt: createdAt },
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
  Effect.gen(function* inspectAndCancel() {
    const state = yield* own
    const peer = yield* own
    const first = yield* seedEffect(state.threadId, { due: 100, created: 20 })
    const earlier = yield* seedEffect(state.threadId, { due: 100, created: 10 })
    const soon = yield* seedEffect(state.threadId, { name: "other", due: 50, created: 30 })
    const leased = yield* seedEffect(state.threadId, { flow: crypto.randomUUID() })
    const other = yield* seedEffect(peer.threadId)
    yield* Effect.promise(async () => {
      await expect(state.getScheduledEffects()).resolves.toMatchObject([{ id: soon }, { id: earlier }, { id: first }])
      await expect(state.getScheduledEffects("alarm")).resolves.toStrictEqual(
        [earlier, first].map((id, i) => ({
          id,
          name: "alarm",
          args: { label: "original" },
          scheduledAt: 100,
          createdAt: (i + 1) * 10,
        }))
      )
      for (const [id, answer] of [
        [other, false],
        [leased, false],
        [earlier, true],
        [earlier, false],
      ] as const) {
        await expect(state.removeScheduledEffect(id)).resolves.toBe(answer)
      }
    })
    expect((yield* rowsOf(state.threadId)).map((r) => r.id)).toStrictEqual([leased, soon, first])
    expect((yield* rowsOf(peer.threadId)).map((r) => r.id)).toStrictEqual([other])
  }).pipe(Effect.provide(worker()))

const emptySchedule = () =>
  Effect.gen(function* emptySchedule() {
    const state = yield* own
    yield* Effect.promise(() => expect(state.getScheduledEffects()).resolves.toStrictEqual([]))
    yield* seedEffect(state.threadId)
    yield* Effect.promise(() => expect(state.getScheduledEffects("absent")).resolves.toStrictEqual([]))
  }).pipe(Effect.provide(worker()))

// Fix round 1, F4: the name resolves in the namespace of the code that calls, so a handle on a thread of another
// package keeps its writer's visibility in both directions, and the row stores the writer's resolution.
const writerNamespace = () => {
  const seen: string[] = []
  const pack = {
    ...project({ provider: new ScriptedProvider([]) }),
    packageId: "standardagent-clock",
    entryAgents: ["assistant"],
    effects: {
      ring: alarm((_s, label) => {
        seen.push(`private ${label}`)
      }),
    },
  }
  const qualified = "standardagent-clock/ring"
  return Effect.gen(function* writerNamespace() {
    const root = yield* own
    const child = yield* seedChild(root.threadId, "standardagent-clock/assistant")
    const handle = yield* Effect.promise(() => childHandle(root, child.id))
    const packed = yield* stateAtRest(child.id)
    const parent = yield* Effect.promise(() => packed.getParentThread())
    if (!parent) {
      throw new Error("No parent handle")
    }
    const schedule = (state: ThreadState, name: string, label: string) =>
      Effect.promise(() => attempt(() => state.scheduleEffect(name, { label })))
    expect(yield* schedule(root, qualified, "own")).toBe("QueueRefused")
    expect(yield* schedule(handle, qualified, "down")).toBe("QueueRefused")
    expect(yield* schedule(handle, "ring", "down")).toBe("done")
    expect(yield* schedule(parent, "ring", "up")).toBe("done")
    expect((yield* rowsOf(child.id)).map((r) => [r.name, r.target])).toStrictEqual([["ring", "ring"]])
    expect((yield* rowsOf(root.threadId)).map((r) => [r.name, r.target])).toStrictEqual([["ring", qualified]])
    yield* polls
    yield* settled(child.id)
    yield* settled(root.threadId)
    expect(seen.sort()).toStrictEqual(["global down", "private up"])
  }).pipe(
    Effect.provide(
      worker(
        {
          ring: alarm((_s, label) => {
            seen.push(`global ${label}`)
          }),
        },
        { packages: [pack], provider: new ScriptedProvider([]) }
      )
    )
  )
}

// Fix round 1, F5: a relayed handle takes its arguments in the call, before the gate it waits for.
const relayedSnapshot = () =>
  Effect.gen(function* relayedSnapshot() {
    const root = yield* own
    const child = yield* seedChild(root.threadId, "assistant")
    const handle = yield* Effect.promise(() => childHandle(root, child.id))
    const input = { label: "at call" }
    const id = yield* Effect.promise(() => {
      const saved = handle.scheduleEffect("alarm", input, 10_000)
      input.label = "after call"
      return saved
    })
    expect((yield* rowsOf(child.id)).map((r) => [r.id, JSON.parse(String(r.args))])).toStrictEqual([
      [id, { label: "at call" }],
    ])
  }).pipe(Effect.provide(worker()))

// Fix round 3, finding 2: a relayed schedule waits for its schema no longer than the handle's deadline.
const relayedStuckSchema = () => {
  const never = z.object({ label: z.string() }).refine(() => new Promise<boolean>(() => {}))
  const stuck = defineEffect("Never validates", never, () => {})
  return Effect.gen(function* relayedStuckSchema() {
    const thread = yield* createThread("assistant")
    const clock = yield* Clock.Clock
    const callback = new Callback(clock.monotonicTimeNanosUnsafe() + 250_000_000n, undefined, clock)
    const control = (yield* ThreadSupervisor).control(thread.id)
    const { state } = yield* atRest(thread, control, { learn: true, callback })
    const child = yield* seedChild(thread.id, "assistant")
    const handle = yield* Effect.promise(() => childHandle(state, child.id))
    const receipt = attempt(() => handle.scheduleEffect("stuck", { label: "late" }))
    const now = () => Promise.race([receipt, Promise.resolve("pending")])
    yield* TestClock.adjust("249 millis")
    expect(yield* Effect.promise(now)).toBe("pending")
    yield* TestClock.adjust("2 millis")
    expect(yield* Effect.promise(now)).toBe("HandleExpired")
    expect(yield* rowsOf(child.id)).toStrictEqual([])
  }).pipe(Effect.provide(worker({ stuck })))
}

// Fix round 3 recheck: once the schema accepts, the insert waits for the connection under the handle's deadline as any
// relayed write does.
const relayedHeldInsert = () => {
  const entered = gate()
  const go = gate()
  const waits = z.object({ label: z.string() }).refine(async () => {
    entered.release()
    await go.opened
    return true
  })
  const waiting = defineEffect("Waits to validate", waits, () => {})
  return Effect.gen(function* relayedHeldInsert() {
    const thread = yield* createThread("assistant")
    const clock = yield* Clock.Clock
    const callback = new Callback(clock.monotonicTimeNanosUnsafe() + 250_000_000n, undefined, clock)
    const control = (yield* ThreadSupervisor).control(thread.id)
    const { state } = yield* atRest(thread, control, { learn: true, callback })
    const child = yield* seedChild(thread.id, "assistant")
    const handle = yield* Effect.promise(() => childHandle(state, child.id))
    const receipt = attempt(() => handle.scheduleEffect("waiting", { label: "late" }))
    yield* Effect.promise(() => entered.opened)
    const held = yield* holdingConnection(
      Effect.gen(function* held() {
        go.release()
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)))
        yield* TestClock.adjust("251 millis")
        return yield* Effect.promise(() => Promise.race([receipt, Promise.resolve("pending")]))
      })
    )
    expect({ held, rows: yield* rowsOf(child.id) }).toStrictEqual({ held: "HandleExpired", rows: [] })
  }).pipe(Effect.provide(worker({ waiting })))
}

// Fix round 3 recheck: a tool whose run ends while its schedule's schema runs gets what ended the run, never the run's
// untagged interruption. A terminated direct run is FlowEnded.
type SchemaEnding = "aborted run, schema accepts" | "aborted run, schema refuses" | "terminated direct run"
const endedDuringSchema = (ending: SchemaEnding) => {
  const entered = gate()
  const go = gate()
  const done = gate()
  let outcome = "not called"
  const waits = z.object({ label: z.string() }).refine(async () => {
    entered.release()
    await go.opened
    return ending !== "aborted run, schema refuses"
  })
  const waiting = defineEffect("Waits to validate", waits, () => {})
  const schedule = defineTool({
    description: "Schedule an effect whose schema waits",
    execute: async (s: ThreadState) => {
      outcome = await attempt(() => s.scheduleEffect("waiting", { label: "ended" }))
      done.release()
      return ok("ran")
    },
  })
  const provider = new ScriptedProvider([{ toolCalls: [{ name: "schedule", arguments: {} }] }, { text: "done" }])
  return Effect.gen(function* endedDuringSchema() {
    const state = yield* own
    const supervisor = yield* ThreadSupervisor
    const run =
      ending === "terminated direct run"
        ? Effect.promise(() => state.invokeTool("schedule", {}))
        : supervisor.send(state.threadId, "start")
    const fiber = yield* Effect.forkChild(run)
    yield* Effect.promise(() => entered.opened)
    if (ending === "terminated direct run") {
      yield* Effect.promise(() => state.terminate())
    } else {
      yield* supervisor.abortAll(true)
    }
    go.release()
    yield* Effect.promise(() => done.opened)
    yield* Fiber.await(fiber)
    const expected = {
      "aborted run, schema accepts": "HandleExpired",
      // The abort interrupts the validation, so its later refusal is never the answer, as with decide's provider.
      "aborted run, schema refuses": "HandleExpired",
      "terminated direct run": "FlowEnded",
    }[ending]
    expect({ outcome, rows: yield* rowsOf(state.threadId) }).toStrictEqual({ outcome: expected, rows: [] })
  }).pipe(
    Effect.ensuring(Effect.sync(go.release)),
    Effect.provide(worker({ waiting }, { provider, tools: { schedule } }))
  )
}

// Fix round 1, F6: the schema validates its own copy, so a preprocessor that edits its input changes neither the stored
// snapshot nor the run's one validation of it.
const preprocessedArgs = () => {
  const seen: unknown[] = []
  // z.unknown passes its input through, so its refinement sees the very array the schema was given.
  const names = z.unknown().superRefine((value) => {
    if (Array.isArray(value)) {
      value.push("default")
    }
  })
  const capture = defineEffect("Normalize names", z.object({ names }), (_s: ThreadState, args) => {
    seen.push(args.names)
  })
  return Effect.gen(function* preprocessedArgs() {
    const state = yield* own
    yield* Effect.promise(() => state.scheduleEffect("capture", { names: ["primary"] }))
    expect((yield* rowsOf(state.threadId)).map((r) => JSON.parse(String(r.args)))).toStrictEqual([
      { names: ["primary"] },
    ])
    yield* polls
    yield* settled(state.threadId)
    expect(seen).toStrictEqual([["primary", "default"]])
  }).pipe(Effect.provide(worker({ capture })))
}

// Fix round 1, F7: the insert reads what the thread classifies at commit, so a handle made before another handle
// classified a value refuses it too.
const olderHandle = () =>
  Effect.gen(function* olderHandle() {
    const state = yield* own
    const older = yield* stateAtRest(state.threadId)
    const marker = crypto.randomUUID()
    yield* Effect.promise(() => state.setEnv("KEY", marker, { type: "secret" }))
    const refusals = yield* Effect.promise(() =>
      Promise.all([state, older].map((s) => attempt(() => s.scheduleEffect("alarm", { label: marker }, 99_999))))
    )
    expect(refusals).toStrictEqual(["SecretInArguments", "SecretInArguments"])
    expect(yield* rowsOf(state.threadId)).toStrictEqual([])
  }).pipe(Effect.provide(worker()))

// Fix round 2, F7: the insert also reads what the tree's admissions sealed, so a handle older than the seal refuses a
// value that only a sibling's environment and the tree's classifications hold.
const sealedForTree = () =>
  Effect.gen(function* sealedForTree() {
    const root = yield* own
    const child = yield* stateAtRest((yield* seedChild(root.threadId, "assistant")).id)
    const sealed = crypto.randomUUID()
    yield* Effect.promise(() => child.setEnv("KEY", sealed, { type: "secret" }))
    yield* Effect.promise(() => child.queueMessage({ role: "user", content: "ordinary" }))
    expect(yield* ThreadStore.use((s) => s.classified(root.threadId))).toContain(sealed)
    const refusal = yield* Effect.promise(() => attempt(() => root.scheduleEffect("alarm", { label: sealed }, 99_999)))
    expect({ refusal, rows: yield* rowsOf(root.threadId) }).toStrictEqual({ refusal: "SecretInArguments", rows: [] })
  }).pipe(Effect.provide(worker()))

// Fix round 3, F1: a schedule seals its caller's set on the tree as a queued message does, so the effect's later run,
// which has no caller, still redacts a value only the scheduling handle knew.
const sealsCallerSet = () =>
  Effect.gen(function* sealsCallerSet() {
    const root = yield* own
    const child = yield* stateAtRest((yield* seedChild(root.threadId, "assistant")).id)
    const sealed = crypto.randomUUID()
    yield* Effect.promise(() => child.setEnv("KEY", sealed, { type: "secret" }))
    expect(yield* ThreadStore.use((s) => s.classified(root.threadId))).not.toContain(sealed)
    yield* Effect.promise(() => child.scheduleEffect("alarm", { label: "ordinary" }, 99_999))
    expect(yield* ThreadStore.use((s) => s.classified(root.threadId))).toContain(sealed)
  }).pipe(Effect.provide(worker()))

const marker = "zq_secret_43809"
const rejection = (call: () => Promise<unknown>) =>
  call().then(
    () => "done",
    (error: { _tag?: string; message?: string }) => `${error._tag}: ${error.message}`
  )

// Fix round 1, F8: a classified value in the name is refused like one in the arguments, through every handle and at
// commit, and an unknown name or a validator's throw reaches the caller as fixed text.
const classifiedName = () =>
  Effect.gen(function* classifiedName() {
    const root = yield* own
    const child = yield* seedChild(root.threadId, "assistant")
    const older = yield* stateAtRest(root.threadId)
    const handle = yield* Effect.promise(() => childHandle(root, child.id))
    yield* Effect.promise(() => root.setEnv("KEY", marker, { type: "secret" }))
    const results = yield* Effect.promise(() =>
      Promise.all([
        attempt(() => root.scheduleEffect(`${marker}_job`, { label: "ordinary" })),
        attempt(() => older.scheduleEffect(`${marker}_job`, { label: "ordinary" })),
        attempt(() => handle.scheduleEffect(`${marker}_job`, { label: "ordinary" })),
        rejection(() => older.scheduleEffect(marker, { label: "ordinary" })),
        rejection(() => older.scheduleEffect("checked", { label: marker })),
      ])
    )
    expect(results.slice(0, 3)).toStrictEqual(["SecretInArguments", "SecretInArguments", "SecretInArguments"])
    expect(results.slice(3)).toStrictEqual([
      expect.stringMatching(/^QueueRefused: /),
      expect.stringMatching(/^InvalidArguments: /),
    ])
    for (const text of results) {
      expect(text).not.toContain(marker)
    }
    expect([...(yield* rowsOf(root.threadId)), ...(yield* rowsOf(child.id))]).toStrictEqual([])
  }).pipe(
    Effect.provide(
      worker({
        alarm: alarm(),
        [`${marker}_job`]: alarm(),
        checked: defineEffect(
          "Check the label",
          z.object({
            label: z.string().superRefine((label) => {
              throw new Error(`invalid ${label}`)
            }),
          }),
          () => {}
        ),
      })
    )
  )

// Fix round 1, F8: a warning names the effect with the classifications that apply when it is logged.
const classifiedWarning = () => {
  const logs: string[] = []
  return Effect.gen(function* classifiedWarning() {
    const state = yield* own
    yield* Effect.promise(() => state.scheduleEffect(`${marker}_job`, { label: "ordinary" }))
    yield* Effect.promise(() => state.setEnv("KEY", marker, { type: "secret" }))
    yield* polls
    yield* settled(state.threadId)
    expect({ rows: yield* rowsOf(state.threadId), logs }).toStrictEqual({
      rows: [],
      logs: ["Effect [redacted]_job threw."],
    })
  }).pipe(
    Effect.provide(
      worker({
        [`${marker}_job`]: alarm(() => {
          throw new Error("ordinary failure")
        }),
      }).pipe(Layer.provideMerge(warnings(logs)))
    )
  )
}

// Fix round 2, F8: a listed record is redacted with what its reader knows when it reads, through the thread's own state
// and a relayed handle, for a value in the thread's classified rows and one only the tree's classifications hold. The
// row keeps what it stored.
const classifiedLater = () =>
  Effect.gen(function* classifiedLater() {
    const root = yield* own
    const childId = (yield* seedChild(root.threadId, "assistant")).id
    const state = yield* stateAtRest(childId)
    const relay = yield* Effect.promise(() => childHandle(root, childId))
    const sibling = yield* stateAtRest((yield* seedChild(root.threadId, "assistant")).id)
    const sealed = crypto.randomUUID()
    const args = { label: marker, nested: { [sealed]: sealed } }
    const id = yield* Effect.promise(() => state.scheduleEffect(`${marker}_job`, args, 99_999))
    yield* Effect.promise(() => state.setEnv("KEY", marker, { type: "secret" }))
    yield* Effect.promise(() => sibling.setEnv("KEY", sealed, { type: "secret" }))
    yield* Effect.promise(() => sibling.queueMessage({ role: "user", content: "ordinary" }))
    const listed = yield* Effect.promise(() =>
      Promise.all([state, relay].map((s) => s.getScheduledEffects(`${marker}_job`)))
    )
    const record = { id, name: "[redacted]_job", args: { label: "[redacted]", nested: { "[redacted]": "[redacted]" } } }
    expect(listed).toStrictEqual([[expect.objectContaining(record)], [expect.objectContaining(record)]])
    expect(yield* rowsOf(childId)).toMatchObject([{ id, name: `${marker}_job`, args: JSON.stringify(args) }])
  }).pipe(Effect.provide(worker({ [`${marker}_job`]: alarm() })))

// Fix round 2, F8: the run's warning is redacted when its receipt commits, so a value another handle classified while
// the handler ran is redacted too.
const classifiedDuringRun = () => {
  const logs: string[] = []
  const entered = gate()
  const leave = gate()
  return Effect.gen(function* classifiedDuringRun() {
    const state = yield* own
    yield* Effect.promise(() => state.scheduleEffect(`${marker}_job`, { label: "ordinary" }))
    yield* polls
    yield* Effect.promise(() => entered.opened)
    yield* Effect.promise(() => state.setEnv("KEY", marker, { type: "secret" }))
    leave.release()
    yield* settled(state.threadId)
    expect({ rows: yield* rowsOf(state.threadId), logs }).toStrictEqual({
      rows: [],
      logs: ["Effect [redacted]_job threw."],
    })
  }).pipe(
    Effect.ensuring(Effect.sync(leave.release)),
    Effect.provide(
      worker({
        [`${marker}_job`]: alarm(async () => {
          entered.release()
          await leave.opened
          throw new Error("ordinary failure")
        }),
      }).pipe(Layer.provideMerge(warnings(logs)))
    )
  )
}

// Fix round 2, F8: arguments JSON cannot hold are refused with fixed text, so neither a key nor a thrown message that
// another handle classified reaches the caller of an older handle.
const notJsonText = () =>
  Effect.gen(function* notJsonText() {
    const state = yield* own
    const older = yield* stateAtRest(state.threadId)
    yield* Effect.promise(() => state.setEnv("KEY", marker, { type: "secret" }))
    const throwing = Object.defineProperty({}, "label", {
      enumerable: true,
      get: () => {
        throw new Error(marker)
      },
    })
    const results = yield* Effect.promise(() =>
      Promise.all([
        rejection(() => older.scheduleEffect("alarm", { [marker]: 1n })),
        rejection(() => older.scheduleEffect("alarm", throwing)),
      ])
    )
    expect(results).toStrictEqual([expect.stringMatching(/^ValueNotJson: /), expect.stringMatching(/^ValueNotJson: /)])
    for (const text of results) {
      expect(text).not.toContain(marker)
    }
    expect(yield* rowsOf(state.threadId)).toStrictEqual([])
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

  it.effect("refuses a delay past the latest storable time and keeps the schedule readable", unstorableDelay)

  it.effect("lists unclaimed effects in time order and cancels only this thread's unclaimed rows", inspectAndCancel)

  it.effect("returns empty arrays for an empty schedule and for an unmatched name", emptySchedule)

  it.effect("resolves a name in the writer's namespace through a handle on another package's thread", writerNamespace)

  it.effect("a relayed schedule stores the arguments as they were at the call", relayedSnapshot)

  it.effect("a relayed schedule whose schema never settles rejects at the handle's deadline", relayedStuckSchema)

  it.effect("a relayed schedule whose insert waits past the handle's deadline rejects at it", relayedHeldInsert)

  for (const ending of [
    "aborted run, schema accepts",
    "aborted run, schema refuses",
    "terminated direct run",
  ] as const) {
    it.effect(`a schedule whose run ends during its schema gets what ended it, ${ending}`, () =>
      endedDuringSchema(ending)
    )
  }

  it.effect("stores the snapshot the schema did not see and validates it once per run", preprocessedArgs)

  it.effect("refuses a value another handle classified before the insert", olderHandle)

  it.effect("refuses a value the tree's classifications sealed before the insert", sealedForTree)

  it.effect("seals the scheduling caller's classified values on its tree", sealsCallerSet)

  it.effect("refuses a classified name and returns fixed text for an unknown name or a throwing schema", classifiedName)

  it.effect("redacts the effect's name in its warning with the classifications at the warning", classifiedWarning)

  it.effect("redacts a listed name and arguments with the classifications at the read", classifiedLater)

  it.effect("redacts a warning with a value another handle classified while the handler ran", classifiedDuringRun)

  it.effect("refuses arguments JSON cannot hold with fixed text", notJsonText)
})
