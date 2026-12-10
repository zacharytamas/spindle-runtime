import { describe, expect, it } from "@effect/vitest"
import { defineTool } from "@standardagents/spec"
import type { CodeExecution, ThreadState } from "@standardagents/spec"
import { Clock, Effect, ManagedRuntime } from "effect"
import { vi } from "vitest"
import { gate, ok } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import * as platform from "#platform"
import { cross } from "#runtime/execution/authority.ts"
import { Callback } from "#runtime/execution/callback.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external, HandleExpired } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { freshState } from "#runtime/test/execution/code-fixtures.ts"
import { childHandle, results, row, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

const runtime = () => ManagedRuntime.make(treeSetup().layer)
const streams = { quiesce: () => Effect.void }
const remove = (id: string) =>
  ThreadSupervisor.use((s) => s.deleteThread(id, { streams })).pipe(Effect.timeout("3 seconds"))

// These gates include cold Worker startup. A failed admission must still reach cleanup.
const ready = <A>(entered: Promise<A>) =>
  Effect.runPromise(Effect.promise(() => entered).pipe(Effect.timeout("4 seconds")))

// A host call proves the Worker has entered the program. Releasing it gives an
// uncancelled run a distinctive successful result, including on the red baseline.
const heldRun = (state: ThreadState) => {
  const entered = gate()
  const finish = gate()
  const run = state.runCode('await hold(); export default "released"', {
    globals: {
      hold: () => {
        entered.release()
        return finish.opened
      },
    },
  })
  return { run, entered: entered.opened, release: finish.release }
}

const startStatus = async (state: ThreadState, enter: () => void) => {
  try {
    return (await state.runCode("enter(); export default 1", { globals: { enter } })).status
  } catch (error) {
    if (error instanceof HandleExpired) {
      return "expired"
    }
    throw error
  }
}

describe("runCode deletion", () => {
  it("settles the at-rest Worker before purge and leaves the pool usable", async () => {
    const rt = runtime()
    try {
      const state = await rt.runPromise(freshState)
      const store = await rt.runPromise(ThreadStore)
      const supervisor = await rt.runPromise(ThreadSupervisor)
      const pool = await supervisor.control(state.threadId).code.pool()
      const held = heldRun(state)
      const atPurge: { running: boolean; workers: number }[] = []
      const purge = store.purgeDeletion
      const spy = vi.spyOn(store, "purgeDeletion").mockImplementation((...args) => {
        atPurge.push({ running: held.run.running, workers: pool.active() })
        return purge(...args)
      })
      try {
        await ready(held.entered)
        await expect(rt.runPromise(remove(state.threadId))).resolves.toEqual([state.threadId])
        expect(atPurge).toEqual([{ running: false, workers: 0 }])
        await expect(held.run).resolves.toMatchObject({ status: "terminated" })
        await expect(rt.runPromise(row(state.threadId))).resolves.toBeUndefined()
        const next = await rt.runPromise(freshState)
        await expect(next.runCode("export default 6 * 7")).resolves.toMatchObject({ status: "success", result: 42 })
      } finally {
        spy.mockRestore()
        held.run.terminate()
        held.release()
      }
    } finally {
      await rt.dispose()
    }
  })

  it("waits for a quarantined Worker's slot even after its handle settles", async () => {
    const rt = runtime()
    // This supported pool fault never acknowledges an interrupt. Its settlement
    // fence answers the caller before the hard-kill timer frees the Worker slot.
    const pool = await platform.lazyCodeWorker([new URL("data:text/javascript,while (true) {}")])
    try {
      const state = await rt.runPromise(freshState)
      const store = await rt.runPromise(ThreadStore)
      const usePool = vi.spyOn(platform, "lazyCodeWorker").mockResolvedValueOnce(pool)
      const started = gate()
      const { start } = pool
      const dispatch = vi.spyOn(pool, "start").mockImplementation((...args) => {
        const worker = start(...args)
        started.release()
        return worker
      })
      const activeAtPurge: number[] = []
      const { purgeDeletion } = store
      const purge = vi.spyOn(store, "purgeDeletion").mockImplementation((...args) => {
        activeAtPurge.push(pool.active())
        return purgeDeletion(...args)
      })
      const run = state.runCode("export default 1")
      try {
        await ready(started.opened)
        expect(pool.active()).toBe(1)
        await rt.runPromise(remove(state.threadId))
        expect(activeAtPurge).toEqual([0])
        await expect(run).resolves.toMatchObject({ status: "terminated" })
      } finally {
        run.terminate()
        purge.mockRestore()
        dispatch.mockRestore()
        usePool.mockRestore()
      }
    } finally {
      await pool.dispose()
      await rt.dispose()
    }
  })

  it("deletes the parent and child while an unrelated at-rest sandbox stays live", async () => {
    const rt = runtime()
    try {
      const parent = await rt.runPromise(freshState)
      const child = await rt.runPromise(Effect.flatMap(seedChild(parent.threadId), (t) => stateAtRest(t.id)))
      const unrelated = await rt.runPromise(freshState)
      const held = [parent, child, unrelated].map(heldRun)
      try {
        await ready(Promise.all(held.map((h) => h.entered)))
        expect((await rt.runPromise(remove(parent.threadId))).toSorted()).toEqual(
          [parent.threadId, child.threadId].toSorted(),
        )
        expect(held.map((h) => h.run.running)).toEqual([false, false, true])
        for (const h of held) {
          h.release()
        }
        await expect(Promise.all(held.map((h) => h.run))).resolves.toMatchObject([
          { status: "terminated" },
          { status: "terminated" },
          { status: "success", result: "released" },
        ])
      } finally {
        for (const h of held) {
          h.run.terminate()
          h.release()
        }
      }
    } finally {
      await rt.dispose()
    }
  })

  it("fences a run waiting for the pool when deletion begins", async () => {
    const rt = runtime()
    try {
      const state = await rt.runPromise(freshState)
      const supervisor = await rt.runPromise(ThreadSupervisor)
      const { code } = supervisor.control(state.threadId)
      const pool = await code.pool()
      const resume = gate()
      const loading = gate()
      const lazy = vi.spyOn(code, "pool").mockImplementation(async () => {
        loading.release()
        await resume.opened
        return pool
      })
      const dispatched = vi.spyOn(pool, "start")
      const pending = state.runCode("export default 1")
      try {
        await ready(loading.opened)
        // Stream quiescence begins after the durable mark. Release the pool there
        // so deletion can wait for the pending dispatch to unwind.
        const marked = gate()
        const deleted = rt.runPromise(
          supervisor
            .deleteThread(state.threadId, {
              streams: { quiesce: () => Effect.sync(marked.release) },
            })
            .pipe(Effect.timeout("3 seconds")),
        )
        await ready(marked.opened)
        resume.release()
        await deleted
        await expect(pending).resolves.toMatchObject({ status: "terminated" })
        expect(dispatched).not.toHaveBeenCalled()
      } finally {
        pending.terminate()
        resume.release()
        dispatched.mockRestore()
        lazy.mockRestore()
      }
    } finally {
      await rt.dispose()
    }
  })

  it("blocks new calls after quiescence while the marked thread still has a row", async () => {
    const rt = runtime()
    try {
      const state = await rt.runPromise(freshState)
      const supervisor = await rt.runPromise(ThreadSupervisor)
      await rt.runPromise(supervisor.markForDeletion(state.threadId, { streams }))
      const entered = vi.fn<() => void>()
      const status = await startStatus(state, entered)
      expect(["terminated", "expired"]).toContain(status)
      expect(entered).not.toHaveBeenCalled()
      await expect(rt.runPromise(remove(state.threadId))).resolves.toEqual([state.threadId])
    } finally {
      await rt.dispose()
    }
  })

  it.effect("blocks runCode after reopen on a durably marked thread", () =>
    withDatabaseFile((filename) =>
      Effect.promise(async () => {
        const open = () => ManagedRuntime.make(makeLayer(treeSetup().setup, { filename }))
        let rt = open()
        let threadId = ""
        try {
          const state = await rt.runPromise(freshState)
          threadId = state.threadId
          const supervisor = await rt.runPromise(ThreadSupervisor)
          await rt.runPromise(supervisor.markForDeletion(threadId, { streams }))
        } finally {
          await rt.dispose()
        }
        rt = open()
        try {
          const supervisor = await rt.runPromise(ThreadSupervisor)
          const pool = await supervisor.control(threadId).code.pool()
          const dispatch = vi.spyOn(pool, "start")
          try {
            const reopened = await rt.runPromise(stateAtRest(threadId))
            const entered = vi.fn<() => void>()
            await expect(startStatus(reopened, entered)).resolves.toBe("terminated")
            expect(entered).not.toHaveBeenCalled()
            expect(dispatch).not.toHaveBeenCalled()
            await rt.runPromise(remove(threadId))
          } finally {
            dispatch.mockRestore()
          }
        } finally {
          await rt.dispose()
        }
      }),
    ),
  )

  it("terminates active sandboxes when a deletion mark interrupts before quiesce, then forgets purged ids", async () => {
    const rt = runtime()
    try {
      const state = await rt.runPromise(freshState)
      const store = await rt.runPromise(ThreadStore)
      const supervisor = await rt.runPromise(ThreadSupervisor)
      const { code } = supervisor.control(state.threadId)
      const pool = await code.pool()
      const held = heldRun(state)
      await ready(held.entered)
      const controller = new AbortController()
      const { markDeletion } = store
      const interrupt = vi
        .spyOn(store, "markDeletion")
        .mockImplementation((...args) =>
          markDeletion(...args).pipe(Effect.tap(() => Effect.sync(() => controller.abort()))),
        )
      try {
        await rt
          .runPromise(supervisor.deleteThread(state.threadId, { streams }), { signal: controller.signal })
          .catch(() => undefined)
      } finally {
        interrupt.mockRestore()
      }
      expect(code.deleting(state.threadId)).toBe(true)
      await expect(rt.runPromise(row(state.threadId))).resolves.toMatchObject({ deleting_at: expect.any(Number) })
      held.release()
      await expect(held.run).resolves.toMatchObject({ status: "terminated" })
      const entered = vi.fn<() => void>()
      await expect(startStatus(state, entered)).resolves.toBe("terminated")
      expect(entered).not.toHaveBeenCalled()
      await rt.runPromise(remove(state.threadId))
      expect(code.deleting(state.threadId)).toBe(false)
      const dispatch = vi.spyOn(pool, "start")
      try {
        await expect(startStatus(state, entered)).resolves.toBe("terminated")
        expect(dispatch).not.toHaveBeenCalled()
      } finally {
        held.run.terminate()
        held.release()
        dispatch.mockRestore()
      }
    } finally {
      await rt.dispose()
    }
  })

  it.effect("blocks pre-existing handles via isMarked when another supervisor marks a shared database", () =>
    withDatabaseFile((filename) =>
      Effect.promise(async () => {
        const open = () => ManagedRuntime.make(makeLayer(treeSetup().setup, { filename }))
        const rt1 = open()
        try {
          const state = await rt1.runPromise(freshState)
          const sup1 = await rt1.runPromise(ThreadSupervisor)
          const { code } = sup1.control(state.threadId)
          const pool = await code.pool()
          expect(code.deleting(state.threadId)).toBe(false)
          const rt2 = open()
          try {
            await rt2.runPromise(ThreadSupervisor.use((sup2) => sup2.markForDeletion(state.threadId, { streams })))
          } finally {
            await rt2.dispose()
          }
          expect(code.deleting(state.threadId)).toBe(false)
          const dispatch = vi.spyOn(pool, "start")
          const entered = vi.fn<() => void>()
          try {
            await expect(startStatus(state, entered)).resolves.toBe("terminated")
            expect(entered).not.toHaveBeenCalled()
            expect(dispatch).not.toHaveBeenCalled()
            await rt1.runPromise(remove(state.threadId))
          } finally {
            dispatch.mockRestore()
          }
        } finally {
          await rt1.dispose()
        }
      }),
    ),
  )

  it.effect("stops an active sandbox when another supervisor deletes its thread on a shared database", () =>
    withDatabaseFile((filename) =>
      Effect.promise(async () => {
        const open = () => ManagedRuntime.make(makeLayer(treeSetup().setup, { filename }))
        const rt1 = open()
        try {
          const state = await rt1.runPromise(freshState)
          const sup1 = await rt1.runPromise(ThreadSupervisor)
          const held = heldRun(state)
          try {
            await ready(held.entered)
            const rt2 = open()
            try {
              await rt2.runPromise(ThreadSupervisor.use((sup2) => sup2.deleteThread(state.threadId, { streams })))
            } finally {
              await rt2.dispose()
            }
            await expect(
              Effect.runPromise(Effect.promise(() => held.run).pipe(Effect.timeout("3 seconds"))),
            ).resolves.toMatchObject({ status: "terminated" })
            expect(sup1.control(state.threadId).code.deleting(state.threadId)).toBe(false)
          } finally {
            held.run.terminate()
            held.release()
          }
        } finally {
          await rt1.dispose()
        }
      }),
    ),
  )

  it("waits on disposal until active sandboxes settle and vacate their Worker slots", async () => {
    const rt = runtime()
    const state = await rt.runPromise(freshState)
    const supervisor = await rt.runPromise(ThreadSupervisor)
    const pool = await supervisor.control(state.threadId).code.pool()
    const held = heldRun(state)
    try {
      await ready(held.entered)
      expect(pool.active()).toBe(1)
      await rt.dispose()
      expect(held.run.running).toBe(false)
      expect(pool.active()).toBe(0)
      await expect(held.run).resolves.toMatchObject({ status: "terminated" })
    } finally {
      held.run.terminate()
      held.release()
      await rt.dispose()
    }
  })

  it("waits on disposal until idle Workers have exited", async () => {
    const rt = runtime()
    try {
      const state = await rt.runPromise(freshState)
      const supervisor = await rt.runPromise(ThreadSupervisor)
      const pool = await supervisor.control(state.threadId).code.pool()
      await expect(state.runCode("export default 1")).resolves.toMatchObject({ status: "success", result: 1 })
      expect(pool.active()).toBe(0)
      expect(pool.size()).toBe(1)
      await rt.dispose()
      expect(pool.size()).toBe(0)
    } finally {
      await rt.dispose()
    }
  })
})

describe("Callback.onEnd", () => {
  it.each(["finish", "expire", "abort"] as const)(
    "delivers a listener registered after %s immediately and once",
    async (edge) => {
      const controller = new AbortController()
      const cb = new Callback(undefined, controller.signal)
      if (edge === "finish") {
        await cb.invoke(() => undefined)
      } else if (edge === "expire") {
        cb.expire()
      } else {
        controller.abort()
      }
      const listener = vi.fn<() => void>()
      const unsubscribe = cb.onEnd(listener)
      try {
        expect(listener).toHaveBeenCalledOnce()
        cb.expire()
        controller.abort()
        expect(listener).toHaveBeenCalledOnce()
      } finally {
        unsubscribe()
      }
    },
  )

  it.each(["abort", "finish"] as const)(
    "delivers once when %s wins the race between abort and return",
    async (first) => {
      const controller = new AbortController()
      const cb = new Callback(undefined, controller.signal)
      const listener = vi.fn<() => void>()
      const unsubscribe = cb.onEnd(listener)
      try {
        if (first === "abort") {
          controller.abort()
        }
        await cb.invoke(() => undefined)
        controller.abort()
        expect(listener).toHaveBeenCalledOnce()
      } finally {
        unsubscribe()
      }
    },
  )

  it("unsubscribes from the callback and its signal", () => {
    const controller = new AbortController()
    const cb = new Callback(undefined, controller.signal)
    const listener = vi.fn<() => void>()
    cb.onEnd(listener)()
    controller.abort()
    cb.expire()
    expect(listener).not.toHaveBeenCalled()
  })

  it.each(["abort", "unsubscribe"] as const)(
    "handles re-entrant sibling %s during completion without double-firing or leaking",
    async (edge) => {
      const controller = new AbortController()
      const cb = new Callback(undefined, controller.signal)
      const second = vi.fn<() => void>()
      let unsubscribe: () => void = () => {}
      cb.onEnd(() => {
        if (edge === "abort") {
          controller.abort()
        } else {
          unsubscribe()
        }
      })
      unsubscribe = cb.onEnd(second)
      try {
        await cb.invoke(() => undefined)
        controller.abort()
        expect(second).toHaveBeenCalledTimes(edge === "abort" ? 1 : 0)
      } finally {
        unsubscribe()
      }
    },
  )
})

const fromChain = (signal: AbortSignal) =>
  Effect.gen(function* () {
    const parent = yield* createThread("assistant")
    const child = yield* seedChild(parent.id)
    const control = (yield* ThreadSupervisor).control(parent.id)
    const { state } = yield* atRest(parent, control, {
      learn: true,
      chain: [{ threadId: parent.id, origin: external, run: { signal, track: () => () => {} } }],
    })
    return yield* Effect.promise(() => childHandle(state, child.id))
  })

describe("runCode ownership", () => {
  it("stops a sandbox on a child handle when an ancestor's chain aborts", async () => {
    const rt = runtime()
    try {
      const controller = new AbortController()
      const child = await rt.runPromise(fromChain(controller.signal))
      const held = heldRun(child)
      try {
        await ready(held.entered)
        controller.abort()
        held.release()
        await expect(held.run).resolves.toMatchObject({ status: "terminated" })
      } finally {
        held.run.terminate()
        held.release()
      }
    } finally {
      await rt.dispose()
    }
  })

  it("terminates a tool's sandbox when its execution's abortSignal fires", async () => {
    const entered = gate()
    const release = gate()
    const seen = Promise.withResolvers<{ status: string; aborted: boolean }>()
    const sandbox = defineTool({
      description: "Hold a sandbox until the execution aborts",
      execute: async (state: ThreadState) => {
        const reply = await state.runCode('await hold(); export default "released"', {
          globals: {
            hold: () => {
              entered.release()
              return release.opened
            },
          },
        })
        seen.resolve({ status: reply.status, aborted: state.execution?.abortSignal.aborted === true })
        return ok(reply.status)
      },
    })
    const { layer } = treeSetup(
      { byModel: { lead: { responses: [{ toolCalls: [{ name: "sandbox", arguments: {} }] }, { text: "done" }] } } },
      { tools: { sandbox } },
    )
    const rt = ManagedRuntime.make(layer)
    try {
      const state = await rt.runPromise(freshState)
      const flow = rt.runPromise(sendMessage(state.threadId, "start")).catch(() => undefined)
      await ready(entered.opened)
      // abortAll aborts each live execution, as a second Ctrl-C does.
      await rt.runPromise(ThreadSupervisor.use((s) => s.abortAll(false)))
      await expect(ready(seen.promise)).resolves.toEqual({ status: "terminated", aborted: true })
      await flow
    } finally {
      release.release()
      await rt.dispose()
    }
  })

  it.each(["return", "expire", "abort"] as const)(
    "stops a child handle's sandbox when the parent callback ends via %s",
    async (edge) => {
      const rt = runtime()
      try {
        const controller = new AbortController()
        const cb = new Callback(undefined, controller.signal)
        const parent = await rt.runPromise(createThread("assistant"))
        const child = await rt.runPromise(seedChild(parent.id))
        const supervisor = await rt.runPromise(ThreadSupervisor)
        const { state } = await rt.runPromise(
          atRest(parent, supervisor.control(parent.id), { learn: true, callback: cb }),
        )
        const relayed = await childHandle(state, child.id)
        const held = heldRun(relayed)
        try {
          await ready(held.entered)
          if (edge === "return") {
            await cb.invoke(() => undefined)
          } else if (edge === "expire") {
            cb.expire()
          } else {
            controller.abort()
          }
          held.release()
          await expect(held.run).resolves.toMatchObject({ status: "terminated" })
        } finally {
          held.run.terminate()
          held.release()
        }
      } finally {
        await rt.dispose()
      }
    },
  )

  it.effect("merges outer authority callbacks with intermediate crossing callbacks", () =>
    Effect.gen(function* () {
      const outerCb = new Callback()
      const innerCb = new Callback()
      const parent = yield* createThread("assistant")
      const child = yield* seedChild(parent.id)
      const grandchild = yield* seedChild(child.id)
      const outer = yield* cross(
        {
          threadId: parent.id,
          origin: external,
          secrets: new Set(),
          names: new Set(),
          callbacks: [outerCb, undefined],
        },
        child,
      )
      const nested = yield* cross(
        {
          threadId: child.id,
          origin: external,
          secrets: new Set(),
          names: new Set(),
          authority: outer,
          callbacks: [outerCb, innerCb, undefined],
        },
        grandchild,
      )
      expect(nested.callbacks).toEqual([outerCb, innerCb])
    }).pipe(Effect.provide(treeSetup().layer)),
  )

  it("stops before pool dispatch when a monotonic callback deadline passes across runs.pool()", async () => {
    const rt = runtime()
    try {
      const clock = await rt.runPromise(Clock.Clock)
      let now = 0n
      const cb = new Callback(1n, undefined, { ...clock, monotonicTimeNanosUnsafe: () => now })
      const thread = await rt.runPromise(createThread("assistant"))
      const supervisor = await rt.runPromise(ThreadSupervisor)
      const control = supervisor.control(thread.id)
      const { state } = await rt.runPromise(atRest(thread, control, { learn: true, callback: cb }))
      const pool = await control.code.pool()
      const loadPool = vi.spyOn(control.code, "pool").mockImplementationOnce(async () => {
        now = 1n
        return pool
      })
      const dispatch = vi.spyOn(pool, "start")
      const run = state.runCode("export default 1")
      try {
        await expect(run).resolves.toMatchObject({ status: "terminated" })
        expect(cb.pastDeadline).toBe(true)
        expect(dispatch).not.toHaveBeenCalled()
      } finally {
        run.terminate()
        dispatch.mockRestore()
        loadPool.mockRestore()
      }
    } finally {
      await rt.dispose()
    }
  })

  it("prevents a Worker from starting on an already-aborted ancestor chain", async () => {
    const rt = runtime()
    try {
      const controller = new AbortController()
      const child = await rt.runPromise(fromChain(controller.signal))
      controller.abort()
      const entered = vi.fn<() => void>()
      const status = await startStatus(child, entered)
      expect(["terminated", "expired"]).toContain(status)
      expect(entered).not.toHaveBeenCalled()
    } finally {
      await rt.dispose()
    }
  })

  it.each([
    "inner terminate",
    "uncaught inner termination",
    "parent abort",
    "callback expiry",
    "ancestor abort",
    "deleteTree",
    "dispose",
  ] as const)("settles nested sandboxes after %s", async (ending) => {
    const rt = runtime()
    const controller = new AbortController()
    const callback = new Callback(undefined, controller.signal)
    const innerEntered = gate()
    const release = gate()
    let inner: CodeExecution | undefined
    let outer: CodeExecution | undefined
    try {
      const state = await rt.runPromise(
        ending === "ancestor abort"
          ? fromChain(controller.signal)
          : Effect.gen(function* () {
              const thread = yield* createThread("assistant")
              const control = (yield* ThreadSupervisor).control(thread.id)
              return (yield* atRest(thread, control, {
                learn: true,
                callback,
              })).state
            }),
      )
      outer = state.runCode("export default await nested()", {
        globals: {
          nested: async () => {
            inner = state.runCode('await hold(); export default "released"', {
              globals: {
                hold: () => {
                  innerEntered.release()
                  return release.opened
                },
              },
            })
            const result = await inner
            if (ending === "uncaught inner termination" && result.status === "terminated") {
              throw new Error("inner run terminated")
            }
            return result.status
          },
        },
      })
      await ready(innerEntered.opened)
      expect.assert(inner)
      if (ending === "inner terminate" || ending === "uncaught inner termination") {
        inner.terminate()
      } else if (ending === "callback expiry") {
        callback.expire()
      } else if (ending === "parent abort" || ending === "ancestor abort") {
        controller.abort()
      } else if (ending === "deleteTree") {
        await rt.runPromise(remove(state.threadId))
      } else {
        await rt.dispose()
      }
      release.release()
      await expect(inner).resolves.toMatchObject({ status: "terminated" })
      const expected = {
        "inner terminate": { status: "success", result: "terminated" },
        "uncaught inner termination": { status: "error", error: { message: "inner run terminated" } },
        "parent abort": { status: "terminated" },
        "ancestor abort": { status: "terminated" },
        "callback expiry": { status: "terminated" },
        deleteTree: { status: "terminated" },
        dispose: { status: "terminated" },
      }
      await expect(outer).resolves.toMatchObject(expected[ending])
    } finally {
      outer?.terminate()
      inner?.terminate()
      release.release()
      await rt.dispose()
    }
  })

  it("allows a fresh terminated-thread handle and refuses an expired handle synchronously", async () => {
    const rt = runtime()
    try {
      const state = await rt.runPromise(freshState)
      await state.terminate()
      const cb = new Callback()
      const fresh = await rt.runPromise(stateAtRest(state.threadId))
      expect(fresh.terminated).toEqual(expect.any(Number))
      await expect(fresh.runCode("export default typeof state")).resolves.toMatchObject({
        status: "success",
        result: "undefined",
      })
      const expired = await rt.runPromise(
        Effect.gen(function* () {
          const thread = yield* ThreadStore.use((store) => store.getThread(state.threadId))
          return (yield* atRest(thread, (yield* ThreadSupervisor).control(thread.id), { learn: true, callback: cb }))
            .state
        }),
      )
      await cb.invoke(() => undefined)
      const refusal = expect.objectContaining({ _tag: "HandleExpired" })
      expect(() => expired.getAgentNames()).toThrow(refusal)
      expect(() => expired.runCode("export default 1")).toThrow(refusal)
      expect(() => Reflect.apply(expired.runCode, expired, [null])).toThrow(refusal)
    } finally {
      await rt.dispose()
    }
  })
})

describe("runCode tool redaction", () => {
  it.each(["return", "throw"] as const)(
    "redacts a bridged host %s in the stored tool message and next model request",
    async (route) => {
      const token = "configured-code-secret-8246"
      const provider = new ScriptedProvider([{ toolCalls: [{ name: "probe", arguments: {} }] }, { text: "done" }])
      const probe = defineTool({
        description: "Read the configured value through a sandbox helper",
        execute: async (state: ThreadState) => {
          const value = await state.env("CODE_SECRET")
          const reply = await state.runCode("export default read()", {
            globals: {
              read: () => {
                if (route === "throw") {
                  throw new Error(`bridge-error=${value}`)
                }
                return `bridge-result=${value}`
              },
            },
          })
          if (reply.status === "error") {
            throw new Error(reply.error?.message)
          }
          return ok(String(reply.result))
        },
      })
      const rt = ManagedRuntime.make(
        makeLayer(
          {
            provider,
            tools: { probe },
            prompt: {
              tools: ["probe"],
              variables: [{ name: "CODE_SECRET", type: "secret", description: "Sandbox test secret", required: true }],
            },
          },
          { instanceEnv: { CODE_SECRET: token } },
        ),
      )
      try {
        const state = await rt.runPromise(freshState)
        await rt.runPromise(sendMessage(state.threadId, "use probe"))
        const rows = await rt.runPromise(results(state.threadId))
        const content = expect.stringContaining(
          route === "throw" ? "bridge-error=[redacted]" : "bridge-result=[redacted]",
        )
        expect(rows).toMatchObject([{ role: "tool", tool_status: route === "throw" ? "error" : "success", content }])
        const [, request] = provider.requests
        expect(request?.messages).toContainEqual(
          expect.objectContaining({
            role: "tool",
            content: route === "throw" ? { type: "error", error: content } : content,
          }),
        )
        expect(JSON.stringify([rows, request])).not.toContain(token)
      } finally {
        await rt.dispose()
      }
    },
  )
})
