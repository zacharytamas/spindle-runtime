import { describe, expect, it } from "@effect/vitest"
import { defineHook } from "@standardagents/spec"
import type { ThreadState } from "@standardagents/spec"
import { Duration, Effect, Predicate } from "effect"
import { TestClock } from "effect/testing"
import { vi } from "vitest"
import { attempt, gate } from "#conformance/scenarios/harness.ts"
import { ScriptedDecisionProvider } from "#conformance/ScriptedDecisionProvider.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { answer, decisionLayer, heldFlow, optionsFor, resting } from "#runtime/test/execution/decide-fixtures.ts"
import { reached, recover } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { childHandle, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const field = (value: unknown, key: string) => (Predicate.hasProperty(value, key) ? value[key] : undefined)

const ignoringSignal = () => {
  const entered = gate()
  const finish = gate()
  const returned = gate()
  const provider = new ScriptedDecisionProvider([
    async () => {
      entered.release()
      await finish.opened
      returned.release()
      return answer()
    },
  ])
  const begin = async (state: ThreadState, signal?: AbortSignal) => {
    const outcome = attempt(() => state.decide({ ...optionsFor(provider.factory), ...(signal && { signal }) }))
    await reached(entered, outcome, "decision provider entry")
    const received = provider.requests[0]?.request.signal
    expect.assert(received)
    expect(received.aborted).toBe(false)
    return { received, outcome }
  }
  return { begin, finish: finish.release, returned: returned.opened }
}

const callerAbort = () => {
  const caller = new AbortController()
  return Effect.gen(function* () {
    const state = yield* resting
    const pending = ignoringSignal()
    try {
      const { received, outcome } = yield* Effect.promise(() => pending.begin(state, caller.signal))
      caller.abort()
      yield* TestClock.adjust("1 millis")
      expect(received.aborted).toBe(true)
      pending.finish()
      yield* Effect.promise(() => pending.returned)
      expect(yield* Effect.promise(() => outcome)).not.toBe("done")
    } finally {
      pending.finish()
    }
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 1, F5: a caller abort rejects with fixed text, before dispatch and during it, so the signal's reason, its
// nested cause and its stack never come back through the rejection.
const abortReason = () => {
  const reason = new Error("fixture-abort-reason", { cause: new Error("fixture-abort-origin") })
  reason.stack = "fixture-abort-stack"
  return reason
}
const disclosed = (error: unknown) =>
  JSON.stringify(error, (_, item) =>
    item instanceof Error ? { ...item, message: item.message, stack: item.stack, cause: item.cause } : item,
  )

const abortText = () => {
  const before = new AbortController()
  before.abort(abortReason())
  const during = new AbortController()
  const entered = gate()
  const finish = gate()
  const provider = new ScriptedDecisionProvider([
    async () => {
      entered.release()
      await finish.opened
      return answer()
    },
  ])
  return Effect.gen(function* () {
    const state = yield* resting
    const early = yield* Effect.promise(() =>
      state.decide({ ...optionsFor(provider.factory), signal: before.signal }).catch((error: unknown) => error),
    )
    const call = state
      .decide({ ...optionsFor(provider.factory), signal: during.signal })
      .catch((error: unknown) => error)
    yield* Effect.promise(() => reached(entered, call, "decision provider entry"))
    during.abort(abortReason())
    finish.release()
    const late = yield* Effect.promise(() => call)
    expect(
      [early, late].map((error) => ({
        tag: field(error, "_tag"),
        message: field(error, "message"),
        cause: field(error, "cause"),
        discloses: disclosed(error).includes("fixture-abort"),
      })),
    ).toStrictEqual(
      Array.from({ length: 2 }, () => ({
        tag: "DecisionAborted",
        message: "The caller's signal aborted this decision",
        cause: undefined,
        discloses: false,
      })),
    )
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 1, F6: a caller abort while the provider is being entered reaches the provider and wins over its answer.
const entryAbort = () => {
  const caller = new AbortController()
  const provider = new ScriptedDecisionProvider([
    () => {
      caller.abort()
      return answer()
    },
  ])
  return Effect.gen(function* () {
    const state = yield* resting
    const outcome = yield* Effect.promise(() =>
      attempt(() => state.decide({ ...optionsFor(provider.factory), signal: caller.signal })),
    )
    expect({ outcome, providerAborted: provider.requests[0]?.request.signal?.aborted }).toStrictEqual({
      outcome: "DecisionAborted",
      providerAborted: true,
    })
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 1, F6: a relayed handle has no flow of its own, so the abort of its source flow, which its chain carries,
// signals the provider and discards its late success.
const relayedSourceAbort = () => {
  const hold = heldFlow()
  const pending = ignoringSignal()
  return Effect.gen(function* () {
    const { root, ref } = yield* family
    const flow = yield* Effect.promise(() => hold.open(root))
    try {
      const relay = yield* Effect.promise(() => childHandle(flow.state, ref))
      const { received, outcome } = yield* Effect.promise(() => pending.begin(relay))
      yield* ThreadSupervisor.use((supervisor) => supervisor.abort(root.threadId))
      yield* TestClock.adjust("1 millis")
      expect(received.aborted).toBe(true)
      pending.finish()
      yield* Effect.promise(() => pending.returned)
      expect(yield* Effect.promise(() => outcome)).toBe("HandleExpired")
    } finally {
      pending.finish()
      flow.release()
      yield* Effect.promise(() => flow.done)
    }
  }).pipe(Effect.provide(treeSetup({}, { tools: { hold: hold.tool } }).layer))
}

const callbackReturn = () => {
  const entered = gate()
  const leave = gate()
  const pending = ignoringSignal()
  let captured: ThreadState | undefined
  const hook = defineHook({
    id: "hold_decision",
    hook: "before_create_message",
    execute: async (s, message) => {
      captured = s
      entered.release()
      await leave.opened
      return message
    },
  })
  return Effect.gen(function* () {
    const root = yield* resting
    const write = root.injectMessage({ role: "user", content: "open hook" })
    try {
      yield* Effect.promise(() => reached(entered, write, "message hook"))
      const handle = captured
      expect.assert(handle)
      expect(handle.execution).toBeNull()
      const { outcome } = yield* Effect.promise(() => pending.begin(handle))
      leave.release()
      yield* Effect.promise(() => write)
      expect(yield* Effect.promise(() => attempt(() => handle.status()))).toBe("HandleExpired")
      pending.finish()
      yield* Effect.promise(() => pending.returned)
      expect(yield* Effect.promise(() => outcome)).toBe("HandleExpired")
    } finally {
      leave.release()
      pending.finish()
      yield* Effect.promise(() => write)
    }
  }).pipe(Effect.provide(makeLayer({ provider: new ScriptedProvider([]), agent: { hooks: [hook.id] }, hooks: [hook] })))
}

// Fix round 2, F6: a caller abort that arrives while the receipt's rows are read, after the provider answered, ends the
// call, which never returns the answer.
const receiptAbort = () => {
  const reading = gate()
  const resume = gate()
  const caller = new AbortController()
  let answered = false
  const provider = new ScriptedDecisionProvider([
    () => {
      answered = true
      return answer()
    },
  ])
  return Effect.gen(function* () {
    const state = yield* resting
    const store = yield* ThreadStore
    const list = store.listEnv.bind(store)
    const spy = vi.spyOn(store, "listEnv").mockImplementation((threadId, origin) =>
      answered
        ? Effect.andThen(
            Effect.promise(() => {
              reading.release()
              return resume.opened
            }),
            list(threadId, origin),
          )
        : list(threadId, origin),
    )
    try {
      const outcome = attempt(() => state.decide({ ...optionsFor(provider.factory), signal: caller.signal }))
      yield* Effect.promise(() => reached(reading, outcome, "receipt read"))
      caller.abort()
      resume.release()
      expect(yield* Effect.promise(() => outcome)).toBe("DecisionAborted")
    } finally {
      resume.release()
      spy.mockRestore()
    }
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 3, F6: a caller abort that arrives during a relayed handle's final liveness read, after the provider answered
// and the receipt was screened, ends the call at once instead of waiting for that read.
const finalReadAbort = () => {
  const hold = heldFlow()
  const reading = gate()
  const resume = gate()
  const caller = new AbortController()
  let answered = false
  const provider = new ScriptedDecisionProvider([
    () => {
      answered = true
      return answer()
    },
  ])
  const held = () =>
    Effect.promise(() => {
      reading.release()
      return resume.opened
    })
  return Effect.gen(function* () {
    const { root, ref } = yield* family
    const runs = yield* RunStore
    const live = runs.live.bind(runs)
    const spy = vi
      .spyOn(runs, "live")
      .mockImplementation((id, origin) => (answered ? Effect.andThen(held(), live(id, origin)) : live(id, origin)))
    const flow = yield* Effect.promise(() => hold.open(root))
    try {
      const relay = yield* Effect.promise(() => childHandle(flow.state, ref))
      const outcome = attempt(() => relay.decide({ ...optionsFor(provider.factory), signal: caller.signal }))
      yield* Effect.promise(() => reached(reading, outcome, "final liveness read"))
      caller.abort()
      const waiting = new Promise((resolve) => {
        setTimeout(resolve, 0, "waiting for the read")
      })
      expect(yield* Effect.promise(() => Promise.race([outcome, waiting]))).toBe("DecisionAborted")
    } finally {
      resume.release()
      spy.mockRestore()
      flow.release()
      yield* Effect.promise(() => flow.done)
    }
  }).pipe(Effect.provide(treeSetup({}, { tools: { hold: hold.tool } }).layer))
}

// Final check, F6: a relayed call whose provider throws ends at the caller's abort while the relay screens that error,
// and nothing of the diagnostic comes back.
const errorScreenAbort = () => {
  const hold = heldFlow()
  const screening = gate()
  const resume = gate()
  const caller = new AbortController()
  let thrown = false
  const provider = new ScriptedDecisionProvider([
    () => {
      thrown = true
      throw new Error("public provider diagnostic")
    },
  ])
  return Effect.gen(function* () {
    const { root, ref } = yield* family
    const runs = yield* RunStore
    const refuse = runs.refuseHeld.bind(runs)
    const held = () =>
      Effect.promise(() => {
        screening.release()
        return resume.opened
      })
    const spy = vi
      .spyOn(runs, "refuseHeld")
      .mockImplementation((...args) => (thrown ? Effect.andThen(held(), refuse(...args)) : refuse(...args)))
    const flow = yield* Effect.promise(() => hold.open(root))
    try {
      const relay = yield* Effect.promise(() => childHandle(flow.state, ref))
      const outcome = relay
        .decide({ ...optionsFor(provider.factory), signal: caller.signal })
        .catch((error: unknown) => error)
      yield* Effect.promise(() => reached(screening, outcome, "relay error screen"))
      caller.abort()
      const waiting = new Promise((resolve) => {
        setTimeout(resolve, 0, "waiting for the screen")
      })
      const settled = yield* Effect.promise(() => Promise.race([outcome, waiting]))
      expect(field(settled, "_tag")).toBe("DecisionAborted")
      expect(disclosed(settled)).not.toContain("public provider diagnostic")
    } finally {
      resume.release()
      spy.mockRestore()
      flow.release()
      yield* Effect.promise(() => flow.done)
    }
  }).pipe(Effect.provide(treeSetup({}, { tools: { hold: hold.tool } }).layer))
}

// Final check, F6: a signal that aborted before the call fires no event again. A relayed call with one rejects at once,
// dispatches nothing, and does not wait for the handle's liveness read.
const spentSignal = () => {
  const hold = heldFlow()
  const resume = gate()
  const caller = new AbortController()
  caller.abort()
  const provider = new ScriptedDecisionProvider([() => answer()])
  return Effect.gen(function* () {
    const { root, ref } = yield* family
    const runs = yield* RunStore
    const live = runs.live.bind(runs)
    let armed = false
    const spy = vi.spyOn(runs, "live").mockImplementation((id, origin) =>
      armed
        ? Effect.andThen(
            Effect.promise(() => resume.opened),
            live(id, origin),
          )
        : live(id, origin),
    )
    const flow = yield* Effect.promise(() => hold.open(root))
    try {
      const relay = yield* Effect.promise(() => childHandle(flow.state, ref))
      armed = true
      const outcome = attempt(() => relay.decide({ ...optionsFor(provider.factory), signal: caller.signal }))
      const waiting = new Promise((resolve) => {
        setTimeout(resolve, 0, "waiting for the read")
      })
      expect(yield* Effect.promise(() => Promise.race([outcome, waiting]))).toBe("DecisionAborted")
      expect(provider.requests).toHaveLength(0)
    } finally {
      armed = false
      resume.release()
      spy.mockRestore()
      flow.release()
      yield* Effect.promise(() => flow.done)
    }
  }).pipe(Effect.provide(treeSetup({}, { tools: { hold: hold.tool } }).layer))
}

// Fix round 2, F6: a provider's signal belongs to its call. A caller that reuses one signal for 32 decisions and aborts
// it after they all settled reaches none of the providers' abort callbacks.
const reusedSignal = () => {
  const caller = new AbortController()
  const fired = { count: 0 }
  return Effect.gen(function* () {
    const state = yield* resting
    const signals: AbortSignal[] = []
    for (let call = 0; call < 32; call++) {
      const provider = new ScriptedDecisionProvider([
        ({ request }) => {
          request.signal?.addEventListener("abort", () => fired.count++, { once: true })
          if (request.signal) {
            signals.push(request.signal)
          }
          return answer()
        },
      ])
      yield* Effect.promise(() => state.decide({ ...optionsFor(provider.factory), signal: caller.signal }))
    }
    const before = fired.count
    caller.abort()
    expect({
      calls: signals.length,
      before,
      after: fired.count,
      aborted: signals.filter((s) => s.aborted).length,
    }).toStrictEqual({
      calls: 32,
      before: 0,
      after: 0,
      aborted: 0,
    })
  }).pipe(Effect.provide(decisionLayer))
}

// Fix round 2, F3: two relayed decisions wait in their providers while another process recovers their source flow. The
// one that answers and the one that throws a diagnostic both reject with HandleExpired, so the caller sees nothing of
// what either provider returned.
const releasedAfterRecovery = (resume: ReturnType<typeof gate>) => {
  const success = gate()
  const failure = gate()
  const answering = new ScriptedDecisionProvider([
    async () => {
      success.release()
      await resume.opened
      return answer()
    },
  ])
  const throwing = new ScriptedDecisionProvider([
    async () => {
      failure.release()
      await resume.opened
      throw new Error("public provider diagnostic")
    },
  ])
  return { success, failure, answering, throwing }
}

const recoveredSource = () => {
  const hold = heldFlow()
  const resume = gate()
  const { setup } = treeSetup({}, { tools: { hold: hold.tool } })
  const providers = releasedAfterRecovery(resume)
  return withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const { id, root, ref } = yield* family
      const flow = yield* Effect.promise(() => hold.open(root))
      try {
        const relay = yield* Effect.promise(() => childHandle(flow.state, ref))
        const succeeded = attempt(() => relay.decide(optionsFor(providers.answering.factory)))
        const failed = relay.decide(optionsFor(providers.throwing.factory)).then(
          () => "returned",
          (error: unknown) => ({
            tag: field(error, "_tag"),
            message: field(error, "message"),
          }),
        )
        yield* Effect.promise(() => reached(providers.success, succeeded, "answering provider"))
        yield* Effect.promise(() => reached(providers.failure, failed, "throwing provider"))
        yield* recover(filename, id)
        resume.release()
        const [answered, diagnostic] = yield* Effect.promise(() => Promise.all([succeeded, failed]))
        expect({ answered, diagnostic }).toMatchObject({
          answered: "HandleExpired",
          diagnostic: { tag: "HandleExpired" },
        })
        expect(JSON.stringify(diagnostic)).not.toContain("public provider diagnostic")
      } finally {
        resume.release()
        flow.release()
        yield* Effect.promise(() => flow.done.catch(() => undefined))
      }
    }).pipe(Effect.provide(makeLayer(setup, { filename }))),
  )
}

describe("decision lifetime", () => {
  it.effect(
    "rejects a caller abort that arrives while the receipt is screened, after the provider answered",
    receiptAbort,
  )

  it.effect("leaves nothing of a settled decision on a caller signal reused for the next ones", reusedSignal)

  it.effect(
    "rejects a caller abort during a relayed handle's final liveness read without waiting for it",
    finalReadAbort,
  )

  it.effect(
    "rejects a caller abort during a relayed handle's error screen with nothing of the diagnostic",
    errorScreenAbort,
  )

  it.effect("rejects a relayed call on an already aborted signal at once, without dispatching", spentSignal)

  it.effect("rejects both a provider's answer and its diagnostic once another process recovers the source flow", () =>
    recoveredSource(),
  )

  it.effect("forwards a caller abort during dispatch and discards the provider's later success", callerAbort)

  it.effect("rejects a caller abort with fixed text that carries none of the signal's reason", abortText)

  it.effect("rejects a caller abort that arrives while the provider is being entered", entryAbort)

  it.effect("signals the provider of a relayed handle at its source flow's abort and discards its late success", () =>
    relayedSourceAbort(),
  )

  it.effect("discards a receipt after an at-rest hook returns with no flow abort or clock advance", callbackReturn)

  for (const end of ["tool deadline", "flow abort"] as const) {
    it.effect(`signals the provider at the ${end} and discards its late success`, () => {
      const hold = heldFlow()
      const pending = ignoringSignal()
      const caller = new AbortController()
      return Effect.gen(function* () {
        const root = yield* resting
        const flow = yield* Effect.promise(() => hold.open(root))
        try {
          const { received, outcome } = yield* Effect.promise(() => pending.begin(flow.state, caller.signal))
          if (end === "tool deadline") {
            yield* TestClock.adjust("99 millis")
            expect(received.aborted).toBe(false)
            yield* TestClock.adjust("1 millis")
          } else {
            yield* ThreadSupervisor.use((supervisor) => supervisor.abort(root.threadId))
            yield* TestClock.adjust("1 millis")
          }
          expect(caller.signal.aborted).toBe(false)
          expect(received.aborted).toBe(true)
          pending.finish()
          yield* Effect.promise(() => pending.returned)
          const receipt = yield* Effect.promise(() => outcome)
          if (end === "tool deadline") {
            expect(receipt).toBe("HandleExpired")
          } else {
            expect(receipt).not.toBe("done")
          }
        } finally {
          pending.finish()
          flow.release()
          yield* Effect.promise(() => flow.done)
        }
      }).pipe(
        Effect.provide(
          makeLayer(
            { provider: new ScriptedProvider([]), tools: { hold: hold.tool } },
            {
              toolTimeout: () => Duration.millis(100),
            },
          ),
        ),
      )
    })
  }
})
