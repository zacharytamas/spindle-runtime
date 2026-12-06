import { expect, it } from "@effect/vitest"
import {
  type AttachmentRef,
  defineAgent,
  defineHandler,
  defineHook,
  definePrompt,
  defineTool,
  type ToolResult,
} from "@standardagents/spec"
import { Clock, ConfigProvider, Duration, Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { handoffEntryEnv } from "#runtime/execution/prepare-sides.ts"
import { CLOSING } from "#runtime/execution/run-status.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { stateAtRest } from "#runtime/execution/trigger.ts"
import { FileStore } from "#runtime/store/FileStore.ts"
import { parseFilePath } from "#runtime/store/file-path.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { firstChild, reached, recover, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, seedChild, settled, toolCall, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"
import { sealedFor } from "#runtime/test/store/env-rows.ts"

it.effect("control C29: recovering a caller releases a target-owned blocking wait on the next poll", () =>
  withDatabaseFile((filename) => {
    const entered = gate(),
      finish = gate()
    const hold = defineHandler({
      execute: async () => {
        entered.release()
        await finish.opened
      },
    })
    const relay = defineTool({
      description: "Wait for a grandchild",
      execute: async (s) =>
        (await firstChild(s)).invokeTool("subagent_create", { agent: "notes", name: "note", arguments: {} }),
    })
    const { setup } = treeSetup({}, { tools: { relay }, handlers: { hold } })
    const project = {
      ...setup,
      agents: (setup.agents ?? []).map((a) =>
        a.name === "asker"
          ? defineAgent({ ...a, sideA: { prompt: "asker", subagents: [{ agent: "notes", blocking: true }] } })
          : a.name === "notes"
            ? defineAgent({ ...a, sideA: { handler: "hold" } })
            : a,
      ),
    }
    return Effect.gen(function* () {
      const { id, ref, root } = yield* family
      const sql = yield* SqlClient
      const outer = root.invokeTool("relay", {})
      try {
        yield* Effect.promise(() => reached(entered, outer, "blocking child"))
        const [wait] = yield* sql<{
          origin_flow: string
          waiters: string
        }>`SELECT origin_flow, waiters FROM subagent_waits`
        expect(wait?.origin_flow).toBe((yield* row(ref))?.flow_id)
        expect(JSON.parse(wait?.waiters ?? "[]")).toContain((yield* row(id))?.flow_id)
        yield* recover(filename, id)
        yield* TestClock.adjust("500 millis")
        expect(yield* row(id)).toMatchObject({ flow_id: null, run_reason: "execution_lost" })
        expect(yield* row(ref)).toMatchObject({ flow_id: null, run_state: "idle" })
        expect(yield* sql`SELECT wait_id FROM subagent_waits`).toEqual([])
      } finally {
        finish.release()
        yield* ThreadSupervisor.use((s) => s.abort(ref))
        yield* Effect.promise(() => outer)
      }
    }).pipe(Effect.provide(makeLayer(project, { filename })))
  }),
)

it.effect(
  "control C29: aborting the middle of three claimed threads signals its target and settles all registrations",
  () => {
    const entered = gate(),
      finish = gate()
    let signalled = false
    const end = defineTool({
      description: "Observe cancellation",
      execute: async (s) => {
        s.execution?.abortSignal.addEventListener(
          "abort",
          () => {
            signalled = true
            finish.release()
          },
          { once: true },
        )
        entered.release()
        await finish.opened
        return ok("end")
      },
    })
    const inner = defineTool({
      description: "Enter the grandchild",
      execute: async (s) => (await firstChild(s)).invokeTool("end", {}),
    })
    const outerTool = defineTool({
      description: "Enter the child",
      execute: async (s) => (await firstChild(s)).invokeTool("inner", {}),
    })
    return Effect.gen(function* () {
      const { id, ref, root } = yield* family
      const grand = (yield* seedChild(ref)).id
      const outer = root.invokeTool("outerTool", {})
      try {
        yield* Effect.promise(() => reached(entered, outer, "grandchild"))
        yield* ThreadSupervisor.use((s) => s.abort(ref))
        yield* TestClock.adjust("1 millis")
        expect(signalled).toBe(true)
      } finally {
        finish.release()
        yield* Effect.promise(() => outer)
      }
      for (const thread of [id, ref, grand]) expect((yield* row(thread))?.flow_id).toBeNull()
    }).pipe(Effect.provide(treeSetup({}, { tools: { outerTool, inner, end } }).layer))
  },
)

it.effect("C43: a direct setup timeout after caller expiry refuses the return", () => {
  let target = ""
  const reading = gate()
  const resume = gate()
  const received = gate()
  let outcome = "pending"
  const work = defineTool({ description: "Read", execute: async () => ok("ready") })
  const relay = defineTool({
    description: "Ask the child",
    execute: async (s) => {
      const child = await firstChild(s)
      outcome = await child.invokeTool("work", {}).then(
        (r) => r.error ?? r.status,
        (e: Error) => e.name,
      )
      received.release()
      return ok("done")
    },
  })
  const stores = Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const store = yield* ThreadStore
      return {
        ...store,
        listEnv: (...args: Parameters<typeof store.listEnv>) =>
          args[0] !== target || args[1]?.kind !== "flow"
            ? store.listEnv(...args)
            : Effect.andThen(
                Effect.promise(() => {
                  reading.release()
                  return resume.opened
                }),
                store.listEnv(...args),
              ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { root, own, ref } = yield* family
    expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toEqual(ok("ready"))
    target = ref
    const pending = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(reading, pending, "direct setup"))
      yield* TestClock.adjust("101 millis")
      resume.release()
      yield* Effect.promise(() => received.opened)
      yield* Effect.promise(() => pending)
      expect(outcome).toBe("HandleExpired")
    } finally {
      resume.release()
    }
  }).pipe(
    Effect.provide(
      makeLayer(treeSetup({}, { tools: { work, relay } }).setup, {
        stores,
        toolTimeout: (name) => (name === "relay" ? Duration.millis(100) : undefined),
      }),
    ),
  )
})

it.effect("C43: an occupied attachment destination needs no writable receiver", () => {
  let report: AttachmentRef
  let calls = 0
  const give = defineTool({
    description: "Return a report",
    execute: async () => {
      calls++
      return { ...ok("completed"), attachments: [report] }
    },
  })
  const paths = (id: string) =>
    SqlClient.use(
      (sql) => sql<{ path: string; content_id: string | null }>`
    SELECT path,content_id FROM files WHERE thread_id=${id}
      AND (path='/attachments' OR path LIKE '/attachments/%') ORDER BY path`,
    )
  const published: Array<Effect.Success<ReturnType<typeof paths>>> = []
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* () {
      const sql = yield* SqlClient
      const runs = yield* RunStore
      return {
        ...runs,
        returnResult: (...args: Parameters<typeof runs.returnResult>) =>
          Effect.onExit(runs.returnResult(...args), () =>
            Effect.gen(function* () {
              published.push(yield* paths(args[2]).pipe(Effect.provideService(SqlClient, sql), Effect.orDie))
            }),
          ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { root, own, ref, id } = yield* family
    yield* Effect.promise(() => root.writeFile("/report", "report", "text/plain"))
    report = yield* FileStore.use((files) => files.attachmentRef(id, parseFilePath("/report"), external))
    yield* Effect.promise(() => own.writeFile("/attachments", "occupied", "text/plain"))
    const parent = yield* Effect.promise(() => own.getParentThread())
    expect.assert(parent)
    const before = yield* paths(ref)
    expect(before).toEqual([{ path: "/attachments", content_id: expect.any(String) }])
    const live = yield* Effect.promise(() => parent.invokeTool("give", {}))
    expect(live).toMatchObject({ status: "success", result: expect.stringContaining("did not copy") })
    expect(live.attachments).toBeUndefined()
    yield* Effect.promise(() => own.terminate())
    const after = yield* Effect.promise(() => parent.invokeTool("give", {}).catch((error: Error) => error.name))
    expect(published).toEqual([before, before])
    expect(yield* paths(ref)).toEqual(before)
    expect(calls).toBe(2)
    expect(after).toEqual(live)
  }).pipe(Effect.provide(makeLayer(treeSetup({}, { tools: { give } }).setup, { stores })))
})

it.effect("C41: queueTool admits synchronously on the first call after handoff", () => {
  let asynchronous = false
  const config = ConfigProvider.make((path) =>
    asynchronous && path.includes("BANNER") ? Effect.promise(() => Promise.resolve(undefined)) : Effect.undefined,
  )
  const noop = defineTool({ description: "Acknowledge", execute: async () => ok("acknowledged") })
  const { setup } = treeSetup({}, { tools: { noop } })
  const agents =
    setup.agents?.map((a) => (a.name === "notes" ? defineAgent({ ...a, name: "successor", exposeAsTool: true }) : a)) ??
    []
  const prompts =
    setup.prompts?.map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            variables: [{ name: "BANNER", type: "text", required: false, description: "Optional heading" }],
          })
        : p,
    ) ?? []
  return Effect.gen(function* () {
    const { own, live, ref } = yield* family
    expect((yield* Effect.promise(() => own.invokeTool("successor", {}))).status).toBe("success")
    const admissions = yield* recordAdmissions
    asynchronous = true
    live.queueTool("noop", {})
    expect(yield* admissions(ref)).toMatchObject([{ kind: "tool" }])
    yield* settled(ref)
    expect(live.agentId).toBe("successor")
    const results = yield* Effect.promise(async () => ({
      emit: await attempt(() => live.emit("progress", {})),
      runCode: await attempt(() => live.runCode("")),
      agents: await attempt(() => expect(live.getAgentNames()).toEqual(own.getAgentNames())),
      prompts: await attempt(() => expect(live.getPromptNames()).toEqual(own.getPromptNames())),
      models: await attempt(() => expect(live.getModelNames()).toEqual(own.getModelNames())),
    }))
    yield* Effect.promise(() => live.getValue("heading"))
    expect(results).toEqual({
      emit: "done",
      runCode: yield* Effect.promise(() => attempt(() => own.runCode(""))),
      agents: "done",
      prompts: "done",
      models: "done",
    })
  }).pipe(Effect.provide(makeLayer({ ...setup, agents, prompts }, { configProvider: config })))
})

// Between setup and entry, a function tool's variable read is a wait of the runtime (audit question 8).
for (const stage of [
  "the preclaim agent read",
  "setup after initialization",
  "a tool variable read between setup and entry",
] as const) {
  it.effect(`${stage === "the preclaim agent read" ? "" : "control "}C42: the deadline covers ${stage}`, () => {
    const hasHandle = gate(),
      start = gate(),
      reading = gate(),
      resume = gate()
    let armed = false,
      childId = "",
      calls = 0,
      receipt = "pending"
    let childCall: Promise<string> | undefined
    function holdOnce<A, E, R>(read: Effect.Effect<A, E, R>) {
      return Effect.suspend(() => {
        if (!armed) return read
        armed = false
        reading.release()
        return Effect.andThen(
          Effect.promise(() => resume.opened),
          read,
        )
      })
    }
    const worker = defineTool({
      description: "Record a completed call",
      variables: [{ name: "WORKER_LOOKUP", description: "Optional setting on worker", type: "text", required: false }],
      execute: async (s) => {
        calls++
        await s.setValue("entry-count", calls)
        return ok("done")
      },
    })
    const relay = defineTool({
      description: "Wait for the child",
      execute: async (s) => {
        const child = await firstChild(s)
        hasHandle.release()
        await start.opened
        armed = true
        childCall = attempt(() => child.invokeTool("worker", {}))
        receipt = await childCall
        return ok(receipt)
      },
    })
    const { setup } = treeSetup({}, { tools: { worker, relay } })
    const agents = (setup.agents ?? []).map((a) =>
      a.name === "notes" ? defineAgent({ ...a, name: "successor", exposeAsTool: true }) : a,
    )
    const services = Layer.effect(
      ThreadStore,
      Effect.gen(function* () {
        const threads = yield* ThreadStore
        return {
          ...threads,
          getThread: (id: string) =>
            stage === "the preclaim agent read" && id === childId
              ? holdOnce(threads.getThread(id))
              : threads.getThread(id),
          listEnv: (...args: Parameters<typeof threads.listEnv>) =>
            stage === "setup after initialization" && args[0] === childId && args[1]?.kind === "flow"
              ? holdOnce(threads.listEnv(...args))
              : threads.listEnv(...args),
          getEnv: (...args: Parameters<typeof threads.getEnv>) =>
            stage === "a tool variable read between setup and entry" &&
            args[0] === childId &&
            args[1] === "WORKER_LOOKUP"
              ? holdOnce(threads.getEnv(...args))
              : threads.getEnv(...args),
        }
      }),
    ).pipe(Layer.provideMerge(inMemory))
    return Effect.gen(function* () {
      const { ref, own, root } = yield* family
      childId = ref
      expect(yield* Effect.promise(() => own.invokeTool("worker", {}))).toEqual(ok("done"))
      expect((yield* row(ref))?.initialized_at).toEqual(expect.any(Number))
      const pending = root.invokeTool("relay", {})
      let atDeadline: { state: unknown; flow: unknown; receipt: string; retry: ToolResult | string }
      try {
        yield* Effect.promise(() => reached(hasHandle, pending, "obtained child handle"))
        if (stage === "the preclaim agent read")
          expect((yield* Effect.promise(() => own.invokeTool("successor", {}))).status).toBe("success")
        start.release()
        yield* Effect.promise(() => reached(reading, pending, stage))
        expect((yield* row(ref))?.run_state).toBe(stage === "the preclaim agent read" ? "idle" : "running")
        yield* TestClock.adjust("101 millis")
        const state = yield* row(ref)
        const retry = yield* Effect.promise(() => own.invokeTool("worker", {}).catch((e: Error) => e.name))
        atDeadline = { state: state?.run_state, flow: state?.flow_id, receipt, retry }
      } finally {
        start.release()
        resume.release()
        yield* Effect.promise(() => pending)
        yield* Effect.promise(() => Promise.resolve(childCall))
      }
      expect({
        ...atDeadline,
        calls,
        stored: yield* Effect.promise(() => own.getValue("entry-count")),
      }).toMatchObject({
        state: "idle",
        flow: null,
        retry: ok("done"),
        calls: 2,
        stored: 2,
        ...(stage === "the preclaim agent read" && { receipt: "HandleExpired" }),
      })
    }).pipe(
      Effect.provide(
        makeLayer(
          { ...setup, agents },
          {
            stores: services,
            toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined),
          },
        ),
      ),
    )
  })
}

it.effect("C42: initialization finishes and releases its claim when the caller deadline passes", () => {
  const entered = gate(),
    release = gate()
  let calls = 0,
    receipt: Promise<string> | undefined
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (s) => {
      entered.release()
      await release.opened
      await s.setValue("initialized", true)
    },
  })
  const work = defineTool({
    description: "Record entry",
    execute: async () => {
      calls++
      return ok("done")
    },
  })
  const relay = defineTool({
    description: "Start child initialization",
    execute: async (s) => {
      const child = await firstChild(s)
      receipt = attempt(() => child.invokeTool("work", {}))
      return ok(await receipt)
    },
  })
  const { setup } = treeSetup({}, { tools: { work, relay }, hooks: [birth] })
  return Effect.gen(function* () {
    const { root, own, ref } = yield* family
    const pending = root.invokeTool("relay", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "birth"))
      yield* TestClock.adjust("101 millis")
      expect(yield* row(ref)).toMatchObject({ initialized_at: null, run_state: "running" })
    } finally {
      release.release()
    }
    yield* Effect.promise(() => pending)
    expect.assert(receipt)
    const outcome = yield* Effect.promise(() => Promise.resolve(receipt))
    expect(yield* row(ref)).toMatchObject({
      initialized_at: expect.any(Number),
      start_failed_at: null,
      run_state: "idle",
      flow_id: null,
    })
    expect(yield* Effect.promise(() => own.getValue("initialized"))).toBe(true)
    expect(calls).toBe(0)
    expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toEqual(ok("done"))
    expect(outcome).toBe("HandleExpired")
  }).pipe(
    Effect.provide(
      makeLayer(withAgentHooks(setup, { asker: ["birth"] }), {
        toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined),
      }),
    ),
  )
})

it.effect("control C42: a pending tool releases its claim at its own limit", () => {
  const entered = gate(),
    release = gate()
  let calls = 0
  const work = defineTool({
    description: "Wait on the first call",
    execute: async () => {
      if (++calls === 1) {
        entered.release()
        await release.opened
      }
      return ok("done")
    },
  })
  return Effect.gen(function* () {
    const { ref, live } = yield* family
    const pending = live.invokeTool("work", {})
    try {
      yield* Effect.promise(() => reached(entered, pending, "tool"))
      yield* TestClock.adjust("99 millis")
      expect((yield* row(ref))?.run_state).toBe("running")
      yield* TestClock.adjust("1 millis")
      expect(yield* row(ref)).toMatchObject({ run_state: "idle", flow_id: null, run_reason: "direct_tool" })
      expect(yield* Effect.promise(() => pending)).toMatchObject({
        status: "error",
        error: expect.stringContaining("timed out"),
      })
      expect(yield* Effect.promise(() => live.invokeTool("work", {}))).toEqual(ok("done"))
    } finally {
      release.release()
    }
  }).pipe(
    Effect.provide(makeLayer(treeSetup({}, { tools: { work } }).setup, { toolTimeout: () => Duration.millis(100) })),
  )
})

for (const stage of ["before the first hook", "inside the insert transaction", "during the after hook"] as const) {
  it.effect(
    `${stage === "before the first hook" ? "" : "control "}C42: a message deadline ${stage} respects the insert's outcome`,
    () => {
      const entered = gate(),
        release = gate()
      let childId = "",
        once = false,
        delayed = true,
        hooks = 0
      let acknowledgment: string | undefined
      const suspend = () =>
        Effect.promise(() => {
          entered.release()
          return release.opened
        })
      const before = defineHook({
        id: "before",
        hook: "before_create_message",
        execute: async (_s, m) => {
          hooks++
          return m
        },
      })
      const after = defineHook({
        id: "after",
        hook: "after_create_message",
        execute: async () => {
          if (stage === "during the after hook" && delayed) {
            entered.release()
            await release.opened
          }
        },
      })
      const relay = defineTool({
        description: "Insert on the child",
        execute: async (s) => {
          const child = await firstChild(s)
          once = true
          acknowledgment = await child.injectMessage({ role: "user", content: "deadline fixture" }).then(
            (m) => m.id,
            (e: Error) => e.name,
          )
          return ok("done")
        },
      })
      const stores = Layer.merge(
        Layer.effect(
          RunStore,
          Effect.gen(function* () {
            const runs = yield* RunStore
            return {
              ...runs,
              precheck: (...args: Parameters<typeof runs.precheck>) =>
                Effect.suspend(() => {
                  if (!once || stage !== "before the first hook" || args[0] !== childId) return runs.precheck(...args)
                  once = false
                  return Effect.andThen(suspend(), runs.precheck(...args))
                }),
            }
          }),
        ),
        Layer.effect(
          MessageStore,
          Effect.gen(function* () {
            const messages = yield* MessageStore
            const sql = yield* SqlClient
            return {
              ...messages,
              insertMessage: (...args: Parameters<typeof messages.insertMessage>) => {
                const insert = messages.insertMessage(...args)
                if (stage !== "inside the insert transaction" || !once || args[0] !== childId) return insert
                once = false
                // The INSERT has run inside this outer transaction. Its COMMIT is still pending.
                return sql.withTransaction(Effect.tap(insert, suspend))
              },
            }
          }),
        ),
      ).pipe(Layer.provideMerge(inMemory))
      const { setup } = treeSetup({}, { tools: { relay }, hooks: [before, after] })
      return Effect.gen(function* () {
        const { ref, root, own } = yield* family
        childId = ref
        const pending = root.invokeTool("relay", {})
        let atDeadline: string | undefined
        try {
          yield* Effect.promise(() => reached(entered, pending, stage))
          yield* TestClock.adjust("101 millis")
          atDeadline = acknowledgment
          if (stage === "inside the insert transaction") expect(atDeadline).toBeUndefined()
        } finally {
          delayed = false
          release.release()
        }
        yield* Effect.promise(() => pending)
        const messages = (yield* Effect.promise(() => own.getMessages())).messages
        if (stage === "before the first hook") {
          expect({ atDeadline, hooks, rows: messages }).toEqual({ atDeadline: "HandleExpired", hooks: 0, rows: [] })
        } else {
          expect(messages).toMatchObject([{ content: "deadline fixture", id: acknowledgment }])
          if (stage === "during the after hook") expect(atDeadline).toBe(acknowledgment)
        }
        expect(yield* Effect.promise(() => own.injectMessage({ role: "user", content: "retry" }))).toMatchObject({
          content: "retry",
        })
      }).pipe(
        Effect.provide(
          makeLayer(withAgentHooks(setup, { asker: ["before", "after"] }), {
            stores,
            toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined),
          }),
        ),
      )
    },
  )
}

it.effect("C42: setup stops after a synchronous schema default crosses the deadline", () =>
  Effect.gen(function* () {
    const base = yield* Clock.Clock
    let offset = 0n,
      active = false,
      afterDeadline = 0,
      calls = 0
    const monotonicTimeNanosUnsafe = () => base.monotonicTimeNanosUnsafe() + offset
    const clock: Clock.Clock = {
      ...base,
      currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
      currentTimeMillis: base.currentTimeMillis,
      currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
      currentTimeNanos: base.currentTimeNanos,
      sleep: (d) => base.sleep(d),
      monotonicTimeNanosUnsafe,
      monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
    }
    const sibling = defineTool({
      description: "Schema with a synchronous default",
      args: z.object({
        heading: z.string().default(() => {
          if (active) {
            if (offset > 0n) afterDeadline++
            else offset = 101_000_000n
          }
          return "heading"
        }),
      }),
      execute: async () => ok("unused"),
    })
    const work = defineTool({
      description: "Record entry",
      execute: async () => {
        calls++
        return ok("done")
      },
    })
    let receipt: Promise<string> | undefined
    const relay = defineTool({
      description: "Ask the initialized child",
      execute: async (s) => {
        const child = await firstChild(s)
        active = true
        receipt = attempt(() => child.invokeTool("work", {}))
        return ok(await receipt)
      },
    })
    yield* Effect.gen(function* () {
      const { root, ref, own } = yield* family
      expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toEqual(ok("done"))
      yield* Effect.promise(() => root.invokeTool("relay", {}))
      expect.assert(receipt)
      const result = yield* Effect.promise(() => Promise.resolve(receipt))
      active = false
      expect(offset).toBe(101_000_000n)
      expect(yield* row(ref)).toMatchObject({ flow_id: null, run_state: "idle" })
      expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toEqual(ok("done"))
      expect({ result, afterDeadline, calls }).toEqual({ result: "HandleExpired", afterDeadline: 0, calls: 2 })
    }).pipe(
      Effect.provide(
        makeLayer(treeSetup({}, { tools: { sibling, work, relay } }).setup, {
          toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined),
        }),
      ),
      Effect.provideService(Clock.Clock, clock),
    )
  }),
)

it.effect("C42: a tool-argument default that fires during setup and crosses the deadline prevents tool entry", () =>
  Effect.gen(function* () {
    const base = yield* Clock.Clock
    let offset = 0n,
      active = false,
      afterDeadline = 0,
      calls = 0
    const monotonicTimeNanosUnsafe = () => base.monotonicTimeNanosUnsafe() + offset
    const clock: Clock.Clock = {
      ...base,
      currentTimeMillisUnsafe: () => base.currentTimeMillisUnsafe(),
      currentTimeMillis: base.currentTimeMillis,
      currentTimeNanosUnsafe: () => base.currentTimeNanosUnsafe(),
      currentTimeNanos: base.currentTimeNanos,
      sleep: (d) => base.sleep(d),
      monotonicTimeNanosUnsafe,
      monotonicTimeNanos: Effect.sync(monotonicTimeNanosUnsafe),
    }
    const work = defineTool({
      description: "Record entry after validating a synchronous default",
      args: z.object({
        heading: z.string().default(() => {
          if (active) {
            if (offset > 0n) afterDeadline++
            else offset = 101_000_000n
          }
          return "heading"
        }),
      }),
      execute: async () => {
        calls++
        return ok("done")
      },
    })
    let receipt: Promise<string> | undefined
    const relay = defineTool({
      description: "Ask the initialized child",
      execute: async (s) => {
        const child = await firstChild(s)
        active = true
        receipt = attempt(() => child.invokeTool("work", {}))
        return ok(await receipt)
      },
    })
    yield* Effect.gen(function* () {
      const { root, ref, own } = yield* family
      expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toEqual(ok("done"))
      yield* Effect.promise(() => root.invokeTool("relay", {}))
      expect.assert(receipt)
      const result = yield* Effect.promise(() => Promise.resolve(receipt))
      active = false
      expect(offset).toBe(101_000_000n)
      expect(yield* row(ref)).toMatchObject({ flow_id: null, run_state: "idle" })
      expect(yield* Effect.promise(() => own.invokeTool("work", {}))).toEqual(ok("done"))
      expect({ result, afterDeadline, calls }).toEqual({ result: "HandleExpired", afterDeadline: 0, calls: 2 })
    }).pipe(
      Effect.provide(
        makeLayer(treeSetup({}, { tools: { work, relay } }).setup, {
          toolTimeout: (n) => (n === "relay" ? Duration.millis(100) : undefined),
        }),
      ),
      Effect.provideService(Clock.Clock, clock),
    )
  }),
)

const promiseExit = (pending: Promise<ToolResult>) =>
  pending.then(
    (result) => ({ kind: "fulfilled" as const, result }),
    (error: Error) => ({ kind: "rejected" as const, tag: error.name }),
  )

for (const end of ["success", "error result", "timeout", "abort", "termination", "recovery"] as const) {
  for (const caller of ["live", "expired"] as const) {
    const control = caller === "live" || end === "success" || end === "error result" || end === "timeout"
    it.effect(`${control ? "control " : ""}C43: ${caller} caller receives the ${end} outcome`, () => {
      const exercise = (filename?: string) => {
        const entered = gate(),
          release = gate(),
          leaveCaller = gate()
        let calls = 0,
          receipt: ReturnType<typeof promiseExit> | undefined
        const work = defineTool({
          description: "Finish the requested operation",
          execute: async () => {
            calls++
            entered.release()
            await release.opened
            return end === "error result" ? { status: "error", error: "ordinary tool error" } : ok("complete")
          },
        })
        const fire = defineHook({
          id: "fire",
          hook: "before_create_message",
          execute: async (s, m) => {
            if (m.content === "request") {
              receipt = promiseExit((await firstChild(s)).invokeTool("work", {}))
              await leaveCaller.opened
              if (caller === "live") await receipt
            }
            return m
          },
        })
        const { setup } = treeSetup({}, { agent: { hooks: ["fire"] }, hooks: [fire], tools: { work } })
        return Effect.gen(function* () {
          const { root, own, ref } = yield* family
          const write = root.injectMessage({ role: "user", content: "request" })
          try {
            yield* Effect.promise(() => reached(entered, write, "producer entry"))
            expect((yield* row(ref))?.run_state).toBe("running")
            expect.assert(receipt)
            leaveCaller.release()
            if (caller === "expired") yield* Effect.promise(() => write)
            if (end === "timeout") yield* TestClock.adjust("100 millis")
            if (end === "abort") yield* ThreadSupervisor.use((s) => s.abort(ref))
            if (end === "termination") yield* Effect.promise(() => own.terminate())
            if (end === "recovery") {
              expect.assert(filename)
              yield* recover(filename, ref)
              yield* TestClock.adjust("250 millis")
            }
            release.release()
            const actual = yield* Effect.promise(() => Promise.resolve(receipt))
            yield* Effect.promise(() => write)
            expect(calls).toBe(1)
            const reasons = {
              success: "direct_tool",
              "error result": "direct_tool",
              timeout: "direct_tool",
              abort: "aborted_by_user",
              termination: "aborted",
              recovery: "execution_lost",
            }
            expect(yield* row(ref)).toMatchObject({
              flow_id: null,
              run_state: end === "recovery" ? "failed" : "idle",
              run_reason: reasons[end],
            })
            if (caller === "expired") expect(actual).toEqual({ kind: "rejected", tag: "HandleExpired" })
            else {
              const results = {
                success: ok("complete"),
                "error result": { status: "error", error: "ordinary tool error" },
                timeout: { status: "error", error: expect.stringContaining("timed out") },
                abort: { status: "error", error: CLOSING.aborted },
                termination: { status: "error", error: CLOSING.terminated },
                recovery: { status: "error", error: CLOSING.lost },
              }
              expect(actual).toEqual({ kind: "fulfilled", result: results[end] })
            }
          } finally {
            leaveCaller.release()
            release.release()
            yield* Effect.promise(() => write)
          }
        }).pipe(
          Effect.provide(
            makeLayer(setup, {
              ...(filename && { filename }),
              toolTimeout: (name) => (end === "timeout" && name === "work" ? Duration.millis(100) : undefined),
            }),
          ),
        )
      }
      return end === "recovery" ? withDatabaseFile(exercise) : exercise()
    })
  }
}

for (const reason of ["invalid input", "outside uses", "fatal setup"] as const) {
  for (const caller of ["live", "expired"] as const) {
    it.effect(`${caller === "live" ? "control " : ""}C43: ${caller} caller receives the ${reason} outcome`, () => {
      const reachedExit = gate(),
        resume = gate(),
        callerDone = gate()
      let armed = false,
        target = "",
        calls = 0,
        receipt: ReturnType<typeof promiseExit> | undefined
      const wait = () =>
        Effect.promise(() => {
          reachedExit.release()
          return resume.opened
        })
      const work = defineTool({
        description: "Count entries",
        execute: async () => {
          calls++
          return ok("done")
        },
      })
      const relay = defineTool({
        description: "Request the member and track its exit",
        uses: reason === "outside uses" ? [] : ["work"],
        execute: async (s) => {
          const child = await firstChild(s)
          armed = true
          const cyclic: Record<string, unknown> = {}
          cyclic.self = cyclic
          receipt = promiseExit(child.invokeTool("work", reason === "invalid input" ? cyclic : {}))
          await reached(reachedExit, receipt, reason)
          if (caller === "live") await receipt
          return ok("requested")
        },
      })
      const stores = Layer.merge(
        Layer.effect(
          RunStore,
          Effect.gen(function* () {
            const runs = yield* RunStore
            return {
              ...runs,
              // R5 screens a rejected argument error. Lookup refusals are fulfilled and project their result instead.
              refuseHeld: (...args: Parameters<typeof runs.refuseHeld>) =>
                reason === "invalid input" && armed
                  ? Effect.andThen(wait(), runs.refuseHeld(...args))
                  : runs.refuseHeld(...args),
              fullSet: (...args: Parameters<typeof runs.fullSet>) =>
                reason === "outside uses" && armed
                  ? Effect.andThen(wait(), runs.fullSet(...args))
                  : runs.fullSet(...args),
            }
          }),
        ),
        Layer.effect(
          ThreadStore,
          Effect.gen(function* () {
            const threads = yield* ThreadStore
            const failure = new SqlError({
              reason: new UnknownError({ cause: new Error("unavailable"), message: "setup read failed" }),
            })
            return {
              ...threads,
              listEnv: (...args: Parameters<typeof threads.listEnv>) =>
                reason === "fatal setup" && armed && args[0] === target && args[1]?.kind === "flow"
                  ? Effect.andThen(wait(), Effect.fail(failure))
                  : threads.listEnv(...args),
            }
          }),
        ),
      ).pipe(Layer.provideMerge(inMemory))
      const { setup } = treeSetup(
        { byModel: { lead: { responses: [{ toolCalls: [toolCall("relay")] }, { text: "done" }] } } },
        { tools: { relay, work } },
      )
      return Effect.gen(function* () {
        const { id, ref } = yield* family
        target = ref
        const before = yield* row(ref)
        const supervisor = yield* ThreadSupervisor
        const request = yield* Effect.forkChild(
          supervisor
            .send(id, "request", {
              onHold: () => Effect.sync(callerDone.release),
            })
            .pipe(Effect.ensuring(Effect.sync(callerDone.release))),
        )
        try {
          yield* Effect.promise(() => reached(reachedExit, callerDone.opened, "producer decision"))
          if (caller === "expired") yield* Effect.promise(() => callerDone.opened)
          expect.assert(receipt)
          resume.release()
          const exit = yield* Effect.promise(() => Promise.resolve(receipt))
          yield* Fiber.join(request)
          expect(calls).toBe(0)
          expect(yield* row(ref)).toMatchObject({
            flow_id: null,
            run_state: reason === "fatal setup" ? "failed" : before?.run_state,
            run_reason: reason === "fatal setup" ? "fatal_error" : before?.run_reason,
          })
          if (caller === "expired") expect(exit).toEqual({ kind: "rejected", tag: "HandleExpired" })
          else if (reason === "outside uses")
            expect(exit).toEqual({
              kind: "fulfilled",
              result: { status: "error", error: expect.stringContaining("does not list work in uses") },
            })
          else
            expect(exit).toEqual({ kind: "rejected", tag: reason === "invalid input" ? "ValueNotJson" : "SetupError" })
        } finally {
          resume.release()
        }
      }).pipe(Effect.provide(makeLayer(setup, { stores })))
    })
  }
}

for (const handles of ["one handle", "two handles"] as const) {
  it.effect(
    `${handles === "two handles" ? "control " : ""}C39: opposite-order gate completions on ${handles} keep each call's commit policy`,
    () => {
      const gateRead = gate(),
        finishGate = gate(),
        olderAtCommit = gate(),
        newerAtCommit = gate(),
        commit = gate()
      const older = { name: "OLDER_LABEL", value: "first label" },
        newer = { name: "NEWER_LABEL", value: "second label" }
      let armed = false
      const { setup } = treeSetup()
      const prompts = (setup.prompts ?? []).map((prompt) => {
        const variable = prompt.name === "notes" ? older : prompt.name === "helper" ? newer : undefined
        return variable
          ? definePrompt({
              ...prompt,
              variables: [{ name: variable.name, description: "Test label", type: "secret", required: false }],
            })
          : prompt
      })
      // Both commits try to delete an absent fixture key. The real SQLite write checks its
      // identifier even when there is no row to change.
      const readGates = Layer.effect(
        RunStore,
        Effect.gen(function* () {
          const runs = yield* RunStore
          return {
            ...runs,
            readGate: (...args: Parameters<typeof runs.readGate>) =>
              Effect.tap(runs.readGate(...args), () => {
                if (!armed) return Effect.void
                armed = false
                gateRead.release()
                return Effect.promise(() => finishGate.opened)
              }),
          }
        }),
      )
      const writes = Layer.effect(
        ThreadStore,
        Effect.gen(function* () {
          const threads = yield* ThreadStore
          return {
            ...threads,
            setValue: (thread, key, _value, origin) =>
              Effect.gen(function* () {
                const first = key === "older"
                const point = first ? olderAtCommit : newerAtCommit
                point.release()
                yield* Effect.promise(() => commit.opened)
                return yield* threads.setValue(thread, first ? older.value : newer.value, null, origin)
              }),
          } satisfies typeof threads
        }),
      )
      const stores = Layer.mergeAll(readGates, writes).pipe(Layer.provideMerge(inMemory))
      return Effect.gen(function* () {
        const { root, ref, live } = yield* family
        const second = handles === "one handle" ? live : yield* Effect.promise(() => root.getChildThread(ref))
        expect.assert(second)
        const sql = yield* SqlClient
        // These snapshots supply only the classifier's inputs. The real target keeps its agent.
        yield* sql`CREATE TEMP TABLE threads AS SELECT * FROM main.threads`
        yield* sql`CREATE TEMP TABLE thread_env AS SELECT * FROM main.thread_env`
        yield* sql`CREATE TEMP TABLE kv AS SELECT * FROM main.kv WHERE 0`
        yield* sql`UPDATE temp.threads SET agent_id='notes' WHERE id=${ref}`
        armed = true
        const firstCall = attempt(() => live.setValue("older", null))
        let secondCall: Promise<string> | undefined
        try {
          yield* Effect.promise(() => reached(gateRead, firstCall, "older gate read"))
          yield* sql`UPDATE temp.threads SET agent_id='helper' WHERE id=${ref}`
          const pending = attempt(() => second.setValue("newer", null))
          secondCall = pending
          yield* Effect.promise(() => reached(newerAtCommit, pending, "newer gate completed first"))
          finishGate.release()
          yield* Effect.promise(() => reached(olderAtCommit, firstCall, "older gate completed second"))
          // The commit's current agent declares neither. Only each call's gate supplied its name.
          yield* sql`UPDATE temp.threads SET agent_id='asker' WHERE id=${ref}`
          const olderValue = yield* sealedFor(sql, ref, older.name, older.value)
          const newerValue = yield* sealedFor(sql, ref, newer.name, newer.value)
          yield* sql`INSERT INTO temp.thread_env (thread_id,name,sealed,type,transfer) VALUES
          (${ref},${older.name},${olderValue},'text',0), (${ref},${newer.name},${newerValue},'text',0)`
        } finally {
          finishGate.release()
          commit.release()
        }
        expect.assert(secondCall)
        const verdicts = yield* Effect.promise(() => Promise.all([firstCall, secondCall]))
        expect(verdicts).toEqual(["SecretInValue", "SecretInValue"])
      }).pipe(Effect.provide(makeLayer({ ...setup, prompts }, { stores })))
    },
  )
}

for (const timing of ["before the gate", "before the commit"] as const) {
  it.effect(`C41: retained and fresh handles apply the source handoff ${timing}`, () => {
    const marker = "source declaration sample"
    const atWrite = gate(),
      proceed = gate()
    const base = treeSetup().setup
    const setup = {
      ...base,
      agents: (base.agents ?? []).map((a) =>
        a.name === "notes" ? defineAgent({ ...a, name: "successor", exposeAsTool: true }) : a,
      ),
      prompts: (base.prompts ?? []).map((p) =>
        p.name === "notes"
          ? definePrompt({
              ...p,
              variables: [{ name: "REVIEW_LABEL", type: "secret", required: false, description: "Source label" }],
            })
          : p,
      ),
    }
    // Deleting an absent fixture key checks the identifier in the write transaction. The
    // acknowledgement is the only data that transaction can persist.
    const stores = Layer.effect(
      ThreadStore,
      Effect.gen(function* () {
        const threads = yield* ThreadStore
        return {
          ...threads,
          setValue: (...args: Parameters<typeof threads.setValue>) =>
            Effect.gen(function* () {
              if (args[1] === "retained") {
                atWrite.release()
                yield* Effect.promise(() => proceed.opened)
              }
              return yield* threads.transaction(
                Effect.andThen(threads.setValue(args[0], marker, null, args[3]), threads.setValue(...args)),
              )
            }),
        }
      }),
    ).pipe(Layer.provideMerge(inMemory))
    return Effect.gen(function* () {
      const { id, ref, root, own, live } = yield* family
      const handoff = Effect.gen(function* () {
        expect(yield* Effect.promise(() => root.invokeTool("successor", {}))).toMatchObject({ status: "success" })
        expect((yield* row(id))?.agent_id).toBe("successor")
        const current = yield* stateAtRest(id)
        yield* Effect.promise(() => current.setEnv("REVIEW_LABEL", marker, { type: "text" }))
      })
      if (timing === "before the gate") yield* handoff
      const retained = attempt(() => live.setValue("retained", "acknowledged"))
      try {
        yield* Effect.promise(() => reached(atWrite, retained, "retained write"))
        if (timing === "before the commit") yield* handoff
      } finally {
        proceed.release()
      }
      const retainedOutcome = yield* Effect.promise(() => retained)
      const current = yield* stateAtRest(id)
      const fresh = yield* Effect.promise(() => current.getChildThread(ref))
      expect.assert(fresh)
      const freshOutcome = yield* Effect.promise(() => attempt(() => fresh.setValue("fresh", "acknowledged")))
      const stored = yield* Effect.promise(() => Promise.all([own.getValue("retained"), own.getValue("fresh")]))
      expect({ retainedOutcome, freshOutcome, stored }).toEqual({
        retainedOutcome: "SecretInValue",
        freshOutcome: "SecretInValue",
        stored: [null, null],
      })
    }).pipe(Effect.provide(makeLayer(setup, { stores })))
  })
}

it.effect("C41: the same source agent's current handoff entry supplies its commit-time default", () => {
  const atCommit = gate(),
    proceed = gate()
  const secondLabel = "second entry sample"
  const entry = (name: string, env: Record<string, string>) =>
    definePrompt({
      name,
      model: "notes",
      toolDescription: "Route",
      prompt: "Route the request.",
      tools: [{ name: "receiver", env }],
    })
  const { setup } = treeSetup()
  const project = {
    ...setup,
    prompts: [
      ...(setup.prompts ?? []),
      entry("first_route", { FIRST_LABEL: "first entry sample" }),
      entry("second_route", { SECOND_LABEL: secondLabel }),
    ],
    agents: [
      ...(setup.agents ?? []),
      defineAgent({
        name: "receiver",
        exposeAsTool: true,
        toolDescription: "Receive",
        sideA: { prompt: "notes" },
        sideB: { human: true },
      }),
    ],
  }
  const stores = Layer.effect(
    ThreadStore,
    Effect.gen(function* () {
      const threads = yield* ThreadStore
      return {
        ...threads,
        setValue: (thread, key, _value, origin) =>
          Effect.gen(function* () {
            if (key === "pending") {
              atCommit.release()
              yield* Effect.promise(() => proceed.opened)
            }
            return yield* threads.setValue(thread, secondLabel, null, origin)
          }),
      } satisfies typeof threads
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { id, ref } = yield* family
    const threads = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    const assign = (prompt: string) => threads.setAgent(id, "receiver", {}, external, { prompt, tool: "receiver" })
    yield* assign("first_route")
    // Isolate entry selection from the eager scan that learns defaults for the whole registry.
    const source = yield* atRest(yield* threads.getThread(id), supervisor.control(id), { learn: false })
    const handle = yield* Effect.promise(() => source.state.getChildThread(ref))
    expect.assert(handle)
    expect(yield* Effect.promise(() => attempt(() => handle.setValue("baseline", null)))).toBe("done")
    const pending = attempt(() => handle.setValue("pending", null))
    try {
      yield* Effect.promise(() => reached(atCommit, pending, "commit after the first entry's gate"))
      yield* assign("second_route")
      const current = yield* threads.getThread(id)
      expect(current).toMatchObject({
        agentId: "receiver",
        handoffEntry: { prompt: "second_route", tool: "receiver" },
      })
      expect(yield* handoffEntryEnv(current, current.agentId)).toEqual({ SECOND_LABEL: secondLabel })
    } finally {
      proceed.release()
    }
    expect(yield* Effect.promise(() => pending)).toBe("SecretInValue")
  }).pipe(Effect.provide(makeLayer(project, { stores })))
})

it.effect("control C41: same-named agents in separate registries apply their own declarations", () => {
  const { setup } = treeSetup()
  const checkRegistry = (privateName: string, publicName: string) => {
    const prompts = (setup.prompts ?? []).map((p) =>
      p.name === "asker"
        ? definePrompt({
            ...p,
            variables: [
              { name: privateName, type: "secret", required: false, description: "This registry's private label" },
              { name: publicName, type: "text", required: false, description: "This registry's display label" },
            ],
          })
        : p,
    )
    return Effect.gen(function* () {
      const { live, own } = yield* family
      // Both stores contain the same text-typed names and values. Only the registry distinguishes them.
      yield* Effect.promise(async () => {
        await own.setEnv("LABEL_A", "alpha sample", { type: "text" })
        await own.setEnv("LABEL_B", "beta sample", { type: "text" })
      })
      const text = (name: string) => (name === "LABEL_A" ? "alpha sample" : "beta sample")
      const publicValue = text(publicName)
      yield* Effect.promise(() => live.setValue("display", publicValue))
      expect(yield* Effect.promise(() => attempt(() => live.setValue("display", text(privateName))))).toBe(
        "SecretInValue",
      )
      expect(yield* Effect.promise(() => own.getValue("display"))).toBe(publicValue)
    }).pipe(Effect.provide(makeLayer({ ...setup, prompts })))
  }
  return Effect.gen(function* () {
    yield* checkRegistry("LABEL_A", "LABEL_B")
    yield* checkRegistry("LABEL_B", "LABEL_A")
  })
})
