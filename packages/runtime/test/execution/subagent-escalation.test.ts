import { expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Clock, Duration, Effect, Fiber } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import * as Statement from "effect/sql/Statement"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, callsOf, gate, ok } from "#conformance/scenarios/harness.ts"
import { PlatformLive } from "#platform"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { notRun } from "#runtime/execution/tools.ts"
import { sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { probe, spawn } from "#runtime/test/cli/processes.ts"
import { childHandle, invoke, row } from "#runtime/test/execution/tree-fixtures.ts"
import {
  calls,
  childOf,
  delivery,
  failedText,
  fnTool,
  pending,
  resultText,
  upwardSetup,
  verifyDelivery,
} from "#runtime/test/execution/upward-fixtures.ts"
import { storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const label = (parent: string, ref: string) =>
  Effect.map(stateAtRest(parent), (s) => s.children.find((c) => c.reference === ref))
const returned = (fn: () => Promise<unknown>) =>
  fn().then(
    () => null,
    (error: unknown) => error,
  )
const heldTool = (action: (state: ThreadState) => Promise<void>) => {
  const entered = gate()
  const leave = gate()
  const tool = fnTool(async (state) => {
    try {
      await action(state)
    } finally {
      entered.release()
      await leave.opened
    }
  })
  return { tool, entered, leave }
}

it.effect("rule 40 notifyParent commits and wakes before the notifying child settles", () => {
  const ready = gate()
  const proceed = gate()
  const phase = heldTool(async (s) => {
    ready.release()
    await proceed.opened
    await s.notifyParent("halfway")
  })
  const env = upwardSetup([calls("notify"), { text: "parked" }], { tools: { notify: phase.tool } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const send = yield* Effect.forkScoped(sendMessage(child, "go"))
    yield* Effect.promise(() => ready.opened)
    try {
      const session = (yield* row(child))?.session_id
      expect(session).toStrictEqual(expect.any(String))
      proceed.release()
      yield* Effect.promise(() => phase.entered.opened)
      yield* verifyDelivery(parent, [delivery(child, "halfway")])
      expect(yield* row(child)).toMatchObject({ run_state: "running", session_id: session })
    } finally {
      proceed.release()
      phase.leave.release()
    }
    yield* Fiber.join(send)
  }).pipe(Effect.provide(env.layer))
})

it.effect("rule 40 rejects invalid child notifications and accepts root strings without a write", () => {
  const env = upwardSetup([])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const local = yield* stateAtRest(child)
    const root = yield* stateAtRest(parent.id)
    const observed = yield* Effect.promise(() =>
      Promise.all([
        returned(() => local.notifyParent("")),
        returned(() => Reflect.apply(local.notifyParent, local, [42])),
        returned(() => root.notifyParent("x")),
        returned(() => root.notifyParent("")),
      ]),
    )
    expect(observed).toMatchObject([
      { _tag: "InvalidArguments", message: expect.stringContaining("non-empty") },
      { _tag: "InvalidArguments", message: expect.stringContaining("string") },
      null,
      null,
    ])
    yield* verifyDelivery(parent, [])
  }).pipe(Effect.provide(env.layer))
})

it.effect("finding 10 a committed notification precedes a later step failure", () => {
  const env = upwardSetup([calls("signal", { notify: "before" }), { reject: new Error("after notification") }])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const { outcome } = yield* sendMessage(child, "go")
    expect(outcome?.reason).toBe("step_error")
    expect.assert(outcome?.error)
    expect(outcome.error.message).toContain("after notification")
    yield* verifyDelivery(parent, [
      delivery(child, "before"),
      delivery(child, failedText(child, outcome.error.message)),
    ])
  }).pipe(Effect.provide(env.layer))
})

it.effect("finding 10 expired hooks, displaced flows and the last transaction fence refuse both child signals", () => {
  const retained: ThreadState[] = []
  const hook = defineHook({
    id: "capture",
    hook: "after_thread_created",
    execute: async (s) => {
      retained.push(s)
    },
  })
  const phase = heldTool(async (s) => {
    retained.push(s)
  })
  let armed = false
  let offset = 0n
  const observations: unknown[] = []
  const write = fnTool(async (s) => {
    armed = true
    observations.push(await returned(() => s.notifyParent("late")))
    armed = false
  })
  const update = fnTool(async (s) => {
    armed = true
    observations.push(await returned(() => s.setStatus("late")))
    armed = false
  })
  const env = upwardSetup([calls("hold"), { text: "done" }], {
    hooks: [hook],
    child: { hooks: ["capture"] },
    tools: { hold: phase.tool, write, update },
    layer: { toolTimeout: (n) => (["write", "update"].includes(n) ? Duration.millis(10) : undefined) },
  })
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock
    const adjust = () => clock.monotonicTimeNanosUnsafe() + offset
    const fenced: unknown[] = []
    yield* Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id, "explicit")
      const run = yield* Effect.forkScoped(sendMessage(child, "go"))
      yield* Effect.promise(() => phase.entered.opened)
      try {
        yield* RunStore.use((s) => s.recoverThread(child, true))
        expect(retained).toHaveLength(2)
        for (const state of retained) {
          const outcomes = yield* Effect.promise(() =>
            Promise.all([returned(() => state.notifyParent("gone")), returned(() => state.setStatus("gone"))]),
          )
          fenced.push(...outcomes)
        }
      } finally {
        phase.leave.release()
      }
      yield* Fiber.await(run)
      for (const name of ["write", "update"]) {
        yield* invoke(child, name)
      }
      expect(fenced).toMatchObject([
        { _tag: "HandleExpired" },
        { _tag: "HandleExpired" },
        { _tag: "FlowEnded" },
        { _tag: "FlowEnded" },
      ])
      expect(observations).toMatchObject([{ _tag: "HandleExpired" }, { _tag: "HandleExpired" }])
      expect(yield* label(parent.id, child)).toMatchObject({ statusText: null })
      yield* verifyDelivery(parent, [])
    }).pipe(
      Effect.provide(env.layer),
      Effect.provideService(Clock.Clock, {
        ...clock,
        monotonicTimeNanosUnsafe: adjust,
        monotonicTimeNanos: Effect.sync(adjust),
      }),
      Effect.provideService(Statement.CurrentTransformer, (statement) =>
        Effect.sync(() => {
          if (armed && /INSERT INTO queue|UPDATE subagents SET status_text/iu.test(statement.compile()[0])) {
            offset += 20_000_000n
            armed = false
          }
          return statement
        }),
      ),
    )
  })
})

it.effect("row 19 a remotely terminated running tool gets FlowEnded and an at-rest child gets ThreadTerminated", () =>
  withDatabaseFile((file) => {
    const entered = gate()
    const proceed = gate()
    const answers: unknown[] = []
    const hold = fnTool(async (s) => {
      entered.release()
      await proceed.opened
      answers.push(await returned(() => s.notifyParent("late")), await returned(() => s.setStatus("late")))
    })
    const env = upwardSetup([calls("hold")], { tools: { hold }, layer: { filename: file } })
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id)
      const rest = yield* stateAtRest(child)
      const send = yield* Effect.forkScoped(sendMessage(child, "run"))
      yield* Effect.promise(() => entered.opened)
      // The local poll is on TestClock. Its displacement cannot run during the remote transaction or the writes.
      try {
        const peer = yield* spawn(file.slice(0, file.lastIndexOf("/")), probe, [
          "terminate",
          "--thread",
          child,
          "--db",
          file,
          "--dir",
          fixture("subagents"),
        ]).pipe(Effect.provide(PlatformLive))
        expect(yield* peer.exit, peer.err.join("\n")).toBe(0)
      } finally {
        proceed.release()
      }
      yield* Fiber.await(send)
      const after = yield* Effect.promise(() =>
        Promise.all([returned(() => rest.notifyParent("late")), returned(() => rest.setStatus("late"))]),
      )
      expect(answers).toMatchObject([
        { _tag: "FlowEnded", why: "terminated" },
        { _tag: "FlowEnded", why: "terminated" },
      ])
      expect(after).toMatchObject([{ _tag: "ThreadTerminated" }, { _tag: "ThreadTerminated" }])
      expect(yield* label(parent.id, child)).toMatchObject({ statusText: null })
      yield* verifyDelivery(parent, [])
    }).pipe(Effect.provide(env.layer))
  }),
)

it.effect("rule 41 setStatus is visible through a fresh parent handle before the child returns", () => {
  const phase = heldTool(async (s) => {
    await s.setStatus("indexing")
  })
  const env = upwardSetup([calls("label"), { text: "done" }], { tools: { label: phase.tool } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const root = yield* stateAtRest(parent.id)
    const local = yield* stateAtRest(child)
    const run = yield* Effect.forkScoped(sendMessage(child, "go"))
    yield* Effect.promise(() => phase.entered.opened)
    try {
      expect(yield* label(parent.id, child)).toMatchObject({ status: "indexing", statusText: "indexing" })
      expect(yield* Effect.promise(() => returned(() => local.setStatus("")))).toMatchObject({
        _tag: "InvalidArguments",
      })
      for (const text of ["x", ""]) {
        yield* Effect.promise(() => root.setStatus(text))
      }
    } finally {
      phase.leave.release()
    }
    yield* Fiber.join(run)
    yield* verifyDelivery(parent, [])
  }).pipe(Effect.provide(env.layer))
})

it.effect(
  "rule 41 sessionStatus is committed before the entered tool result, including self-stop but excluding a skipped call",
  () => {
    const validating = gate()
    const release = gate()
    const update = defineTool({
      description: "Update",
      args: z.object({ status: z.string() }).refine(async (args) => {
        if (args.status === "skipped") {
          validating.release()
          await release.opened
        }
        return true
      }),
      execute: async (s, { status }) => {
        if (status === "self stop") {
          s.execution?.stop()
        }
        return ok("ran")
      },
    })
    const statusCall = (status: string) => ({
      toolCalls: [{ id: `label-${status}`, name: "update_status", arguments: { status } }],
    })
    const env = upwardSetup(
      [statusCall("before result"), { text: "done" }, statusCall("self stop"), statusCall("skipped")],
      { tools: { update_status: update } },
    )
    return Effect.gen(function* () {
      const parent = yield* env.park
      const sql = yield* SqlClient
      yield* sql`CREATE TEMP TABLE captured(child TEXT,label TEXT)`
      yield* sql`CREATE TEMP TRIGGER capture_label AFTER INSERT ON messages WHEN NEW.role='tool' AND NEW.tool_call_id LIKE 'label-%' BEGIN INSERT INTO captured SELECT NEW.thread_id,status_text FROM subagents WHERE reference=NEW.thread_id; END`
      const captured = []
      for (const status of ["before result", "self stop", "skipped"]) {
        const child = yield* childOf(parent.id)
        const run = yield* Effect.forkScoped(sendMessage(child, "status"))
        if (status === "skipped") {
          yield* Effect.promise(() => validating.opened)
          try {
            yield* ThreadSupervisor.use((s) => s.stop(child))
          } finally {
            release.release()
          }
        }
        yield* Fiber.join(run)
        const m = (yield* storedMessages(child)).messages.find((m) => m.role === "tool")
        if (status === "skipped") {
          expect(m?.content).toContain(notRun.error)
        }
        captured.push(yield* sql`SELECT label FROM captured WHERE child=${child}`)
      }
      expect(captured).toEqual([[{ label: "before result" }], [{ label: "self stop" }], [{ label: null }]])
    }).pipe(Effect.provide(env.layer))
  },
)

const options = { result: "r", notifyParent: "n", status: "waiting for clarification" }
for (const mode of ["implicit", "explicit"] as const) {
  it.effect(`rule 42 ${mode} stopSession commits the label and ordered parent entries with the close`, () => {
    const env = upwardSetup([calls("signal", { stop: options })])
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id, mode)
      yield* sendMessage(child, "finish")
      expect(yield* row(child)).toMatchObject({ session_id: null, run_reason: "state_stop_session" })
      expect(yield* label(parent.id, child)).toMatchObject({ status: options.status, statusText: options.status })
      yield* verifyDelivery(parent, [
        delivery(child, "n"),
        ...(mode === "implicit" ? [delivery(child, resultText(child, "r"))] : []),
      ])
    }).pipe(Effect.provide(env.layer))
  })
}

it.effect("rule 42 recorded options become visible only when their own close commits", () => {
  const phase = heldTool((s) => s.stopSession(options))
  const env = upwardSetup([calls("record"), calls("signal", { stop: options })], { tools: { record: phase.tool } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const run = yield* Effect.forkScoped(sendMessage(child, "close"))
    yield* Effect.promise(() => phase.entered.opened)
    try {
      yield* RunStore.use((s) => s.terminate(child, external))
    } finally {
      phase.leave.release()
    }
    yield* Fiber.await(run)
    expect(yield* label(parent.id, child)).toMatchObject({ statusText: null })
    expect(yield* pending(parent.id)).toStrictEqual([])
    const survivor = yield* childOf(parent.id)
    yield* sendMessage(survivor, "close")
    expect(yield* label(parent.id, survivor)).toMatchObject({ statusText: options.status })
    yield* verifyDelivery(parent, [delivery(survivor, "n"), delivery(survivor, resultText(survivor, "r"))])
  }).pipe(Effect.provide(env.layer))
})

it.effect(
  "rule 42 rejects empty child escalation options, accepts an empty result and accepts empty root notification",
  () => {
    const answers: string[] = []
    const bad = fnTool(async (s) => {
      for (const field of ["notifyParent", "status"]) {
        answers.push(await attempt(() => s.stopSession({ result: "x", [field]: "" })))
      }
    })
    const env = upwardSetup([calls("bad"), { text: "paused" }, calls("signal", { stop: { result: "" } })], {
      tools: { bad },
    })
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id)
      yield* sendMessage(child, "invalid")
      expect(answers).toStrictEqual(["InvalidArguments", "InvalidArguments"])
      expect((yield* row(child))?.session_id).toStrictEqual(expect.any(String))
      expect(yield* pending(parent.id)).toStrictEqual([])
      yield* sendMessage(child, "empty result")
      yield* verifyDelivery(parent, [delivery(child, resultText(child))])
      expect((yield* invoke(parent.id, "signal", { stop: { notifyParent: "" } })).status).toBe("success")
      expect((yield* row(parent.id))?.run_reason).toBe("state_stop_session")
    }).pipe(Effect.provide(env.layer))
  },
)

it.effect(
  "rule 42 throwing option getters and prototype traps reject safely and a getter crossing the deadline cannot close",
  () => {
    const answers: string[] = []
    let shift = 0n
    const hostile = fnTool(async (s) => {
      const throws = () => {
        throw new Error("untrusted")
      }
      for (const options of [
        Object.defineProperty({}, "result", { get: throws }),
        new Proxy({}, { getPrototypeOf: throws }),
        { status: 42 },
      ]) {
        answers.push(await attempt(() => Reflect.apply(s.stopSession, s, [options])))
      }
      answers.push(
        await attempt(() =>
          s.stopSession({
            get result() {
              shift += 20_000_000n
              return "late"
            },
          }),
        ),
      )
    })
    const env = upwardSetup([calls("hostile"), { text: "paused" }], {
      tools: { hostile },
      layer: { toolTimeout: (n) => (n === "hostile" ? Duration.millis(10) : undefined) },
    })
    return Effect.gen(function* () {
      const clock = yield* Clock.Clock
      const now = () => clock.monotonicTimeNanosUnsafe() + shift
      yield* Effect.gen(function* () {
        const parent = yield* env.park
        const child = yield* childOf(parent.id)
        yield* sendMessage(child, "go")
        expect(answers).toStrictEqual(["InvalidArguments", "InvalidArguments", "InvalidArguments", "HandleExpired"])
        expect((yield* row(child))?.session_id).toStrictEqual(expect.any(String))
        yield* verifyDelivery(parent, [])
      }).pipe(
        Effect.provide(env.layer),
        Effect.provideService(Clock.Clock, {
          ...clock,
          monotonicTimeNanosUnsafe: now,
          monotonicTimeNanos: Effect.sync(now),
        }),
      )
    })
  },
)

it.effect("section 1 a failure masks the label and the next session clears it", () => {
  const env = upwardSetup([
    calls("signal", { status: "half done" }),
    { reject: new Error("failed") },
    { text: "ready" },
  ])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id, "explicit")
    yield* sendMessage(child, "first")
    expect(yield* label(parent.id, child)).toMatchObject({ status: "failed", statusText: "half done" })
    yield* sendMessage(child, "restart")
    expect(yield* label(parent.id, child)).toMatchObject({ status: "awaiting_human", statusText: null })
    yield* verifyDelivery(parent, [])
  }).pipe(Effect.provide(env.layer))
})

it.effect("rules 28 and C25 a relayed handle refuses stopSession and signals the parent as the child", () => {
  const env = upwardSetup([])
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const local = yield* stateAtRest(parent.id)
    const handle = yield* Effect.promise(() => childHandle(local, child))
    const outcomes = yield* Effect.promise(() =>
      Promise.all([
        returned(() => handle.setStatus("x")),
        returned(() => handle.notifyParent("x")),
        returned(() => handle.stopSession()),
      ]),
    )
    expect(outcomes).toMatchObject([
      null,
      null,
      { _tag: "InvalidArguments", message: expect.stringContaining("another thread") },
    ])
    expect(yield* label(parent.id, child)).toMatchObject({ statusText: "x" })
    yield* verifyDelivery(parent, [delivery(child, "x")])
  }).pipe(Effect.provide(env.layer))
})

it.effect(
  "specification:threads/execution-state:d0569ee5 and threads:6a8e34ca child status remains its run state and closing leaves the thread alive",
  () => {
    let after: unknown
    let before: unknown
    const probe = fnTool(async (s) => {
      before = await s.status()
      await s.setStatus("label")
      after = await s.status()
      await s.stopSession()
    })
    const env = upwardSetup([calls("probe")], { tools: { probe } })
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id)
      yield* sendMessage(child, "go")
      expect(before).toMatchObject({ state: "running" })
      expect(after).toStrictEqual(before)
      expect(yield* row(child)).toMatchObject({
        run_reason: "state_stop_session",
        session_id: null,
        terminated_at: null,
      })
    }).pipe(Effect.provide(env.layer))
  },
)

it.effect("rule 5 a bound call and its hooks retain the stored arguments after provider and schema mutation", () => {
  const args = { result: "original", files: ["/original"] }
  const stored = defineHook({
    id: "mutate",
    hook: "after_create_message",
    execute: async (_s, m) => {
      if (m.tool_calls?.includes('"finish"')) {
        args.result = "provider"
        args.files = ["/provider"]
      }
    },
  })
  const observed: string[] = []
  const done = defineHook({
    id: "done",
    hook: "tool_call_done",
    execute: async (_s, call) => {
      if (call.function.name === "finish") {
        observed.push(call.function.arguments)
      }
    },
  })
  const finish = {
    ...defineTool({ description: "Mutate the input", execute: async () => ok("ran") }),
    args: z.preprocess(
      (v) => {
        if (v && typeof v === "object") {
          Object.assign(v, { result: "schema", files: ["/schema"] })
        }
        return v
      },
      z.object({ result: z.string(), files: z.array(z.string()) }),
    ),
  }
  const env = upwardSetup([calls("noop", new Proxy({ x: "input" }, {})), calls("finish", args)], {
    tools: { finish },
    hooks: [stored, done],
    child: { hooks: ["mutate", "done"] },
  })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    yield* sendMessage(child, "go")
    const { messages } = yield* storedMessages(child)
    expect(messages.find((m) => m.role === "tool" && m.tool_call_id === "call_1")).toMatchObject({
      content: "ran",
      tool_status: "success",
    })
    const original = { result: "original", files: ["/original"] }
    const [storedCall] = callsOf(messages.find((m) => m.tool_calls?.includes('"finish"')))
    expect.assert(storedCall)
    expect(JSON.parse(storedCall.function.arguments)).toStrictEqual(original)
    expect(observed.map((v) => JSON.parse(v))).toStrictEqual([original])
    yield* verifyDelivery(parent, [
      delivery(
        child,
        `${resultText(child, "original")}\n\nSpindle did not copy /original, because /original does not exist.`,
      ),
    ])
  }).pipe(Effect.provide(env.layer))
})

it.effect("N3 abort settles before validation returns and only a later entered sessionStatus call writes a label", () =>
  Effect.gen(function* () {
    for (const name of ["noop", "update_status"]) {
      const validating = gate()
      const release = gate()
      const tool = defineTool({
        description: "Wait in validation",
        args: z.object({ status: z.string() }).refine(async () => {
          validating.release()
          await release.opened
          return true
        }),
        execute: async () => ok("unexpected"),
      })
      const env = upwardSetup(
        [calls(name, { status: "value" }), calls(name, { status: "entered" }), { text: "done" }],
        { tools: { [name]: tool } },
      )
      yield* Effect.gen(function* () {
        const parent = yield* env.park
        const child = yield* childOf(parent.id)
        const run = yield* Effect.forkScoped(sendMessage(child, "go"))
        yield* Effect.promise(() => validating.opened)
        try {
          yield* ThreadSupervisor.use((s) => s.abort(child))
          yield* TestClock.adjust("1 millis")
          expect((yield* row(child))?.run_reason).toBe("aborted_by_user")
        } finally {
          release.release()
        }
        yield* Fiber.await(run)
        expect(yield* label(parent.id, child)).toMatchObject({ statusText: null })
        yield* sendMessage(child, "valid")
        expect(yield* label(parent.id, child)).toMatchObject({
          statusText: name === "update_status" ? "entered" : null,
        })
      }).pipe(Effect.provide(env.layer))
    }
  }),
)

it.effect(
  "specification:subagents:ce7cb361 an explicit child's standalone notifyParent still reaches the parent",
  () => {
    const env = upwardSetup([calls("signal", { notify: "escalated" }), { text: "paused" }])
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id, "explicit")
      yield* sendMessage(child, "go")
      expect(yield* row(child)).toMatchObject({ run_reason: "stop_on_response", session_id: expect.any(String) })
      yield* verifyDelivery(parent, [delivery(child, "escalated")])
    }).pipe(Effect.provide(env.layer))
  },
)

it.effect("review finding 4 an entered sessionStatus tool keeps its label when an abort ends the run", () => {
  const entered = gate()
  const leave = gate()
  const update = defineTool({
    description: "Record update",
    args: z.object({ status: z.string() }),
    execute: async () => {
      entered.release()
      await leave.opened
      return ok("completed")
    },
  })
  const env = upwardSetup([calls("update_status", { status: "in progress" })], { tools: { update_status: update } })
  return Effect.gen(function* () {
    const parent = yield* env.park
    const child = yield* childOf(parent.id)
    const sql = yield* SqlClient
    yield* sql`CREATE TEMP TABLE captured(label TEXT)`
    yield* sql`CREATE TEMP TRIGGER capture_label AFTER INSERT ON messages WHEN NEW.role='tool' BEGIN INSERT INTO captured SELECT status_text FROM subagents WHERE reference=NEW.thread_id; END`
    const run = yield* Effect.forkScoped(sendMessage(child, "go"))
    yield* Effect.promise(() => entered.opened)
    try {
      yield* ThreadSupervisor.use((s) => s.abort(child))
      yield* Effect.yieldNow
    } finally {
      leave.release()
    }
    expect((yield* Fiber.join(run)).outcome?.reason).toBe("aborted_by_user")
    expect(yield* label(parent.id, child)).toMatchObject({ statusText: "in progress" })
    // The label commits before the call's result, here the one the abort synthesizes.
    expect(yield* sql`SELECT label FROM captured`).toEqual([{ label: "in progress" }])
  }).pipe(Effect.provide(env.layer))
})

for (const ending of ["abort with a failing label write", "terminate"] as const) {
  it.effect(`fix round 2 item 3 an entered sessionStatus call's ${ending} reports what happened to its label`, () => {
    const entered = gate()
    const leave = gate()
    const update = defineTool({
      description: "Record update",
      args: z.object({ status: z.string() }),
      execute: async () => {
        entered.release()
        await leave.opened
        return ok("completed")
      },
    })
    const env = upwardSetup([calls("update_status", { status: "in progress" })], {
      tools: { update_status: update },
    })
    return Effect.gen(function* () {
      const parent = yield* env.park
      const child = yield* childOf(parent.id)
      const sql = yield* SqlClient
      yield* sql`CREATE TEMP TRIGGER failed_label BEFORE UPDATE OF status_text ON subagents
        WHEN NEW.status_text='in progress' BEGIN SELECT RAISE(FAIL,'simulated status write failure'); END`
      const run = yield* Effect.forkScoped(sendMessage(child, "go"))
      yield* Effect.promise(() => entered.opened)
      try {
        if (ending === "terminate") {
          yield* sql`DROP TRIGGER failed_label`
          yield* ThreadSupervisor.use((s) => s.control(child).terminate(external))
        } else {
          yield* ThreadSupervisor.use((s) => s.abort(child))
        }
        yield* Effect.yieldNow
      } finally {
        leave.release()
      }
      const { outcome } = yield* Fiber.join(run)
      expect(yield* label(parent.id, child)).toMatchObject({ statusText: null })
      // A storage failure fails the run. A refusal because the flow ended is the termination's own outcome.
      if (ending === "terminate") {
        expect(outcome).toMatchObject({ status: "idle", reason: "aborted" })
      } else {
        expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
      }
    }).pipe(Effect.provide(env.layer))
  })
}
