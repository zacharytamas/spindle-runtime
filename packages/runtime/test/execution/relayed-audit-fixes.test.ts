import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool, type ThreadState } from "@standardagents/spec"
import { ConfigProvider, Duration, Effect, Fiber, Layer, Option } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { firstChild, reached, withAgentHooks } from "#runtime/test/execution/relayed-code-fixtures.ts"
import { family, recordAdmissions } from "#runtime/test/execution/relayed-write-fixtures.ts"
import { row, seedChild, treeSetup } from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

// Fix round 1 of the M3b-6c build: the audit's probes for the blockers it fixes (B1, B6, B8, B9, B10, B12).

it.effect("B1 C43: a receipt memo miss keeps the first published result and calls the tool once", () => {
  const published = gate()
  const release = gate()
  let calls = 0
  const worker = defineTool({
    description: "Record one delivery",
    execute: async (s) => {
      const value = String(++calls)
      await s.injectMessage({ role: "user", content: value })
      return ok(value)
    },
  })
  const { setup } = treeSetup({}, { tools: { worker } })
  const prompts =
    setup.prompts?.map((prompt) =>
      prompt.name === "notes"
        ? definePrompt({
            ...prompt,
            variables: [{ name: "AUDIT_OPTION", type: "text", description: "Optional text setting", required: false }],
          })
        : prompt,
    ) ?? []
  const config = ConfigProvider.make((path) =>
    path.includes("AUDIT_OPTION") ? Effect.promise(async () => undefined) : Effect.undefined,
  )
  const stores = Layer.effect(
    RunStore,
    Effect.gen(function* () {
      const runs = yield* RunStore
      return {
        ...runs,
        returnResult: (...args: Parameters<typeof runs.returnResult>) =>
          Effect.tap(runs.returnResult(...args), () =>
            Effect.promise(() => {
              published.release()
              return release.opened
            }),
          ),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { live, id, own } = yield* family
    const result = live.invokeTool("worker", {})
    try {
      yield* Effect.promise(() => reached(published, result, "publication"))
      yield* ThreadStore.use((threads) => threads.setAgent(id, "notes", {}, external, null))
    } finally {
      release.release()
    }
    const receipt = yield* Effect.promise(() => result)
    const messages = yield* Effect.promise(() => own.getMessages({ order: "asc" }))
    expect({ receipt, calls, contents: messages.messages.map((m) => m.content) }).toEqual({
      receipt: ok("1"),
      calls: 1,
      contents: ["1"],
    })
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.provide(makeLayer({ ...setup, prompts }, { stores })),
  )
})

it.effect("B1 C38: a crossed message commit that misses the memo retries without running its hook again", () => {
  const hooked = gate()
  const resume = gate()
  let calls = 0
  const count = defineHook({
    id: "count",
    hook: "before_create_message",
    execute: async (_s, m) => {
      calls++
      hooked.release()
      await resume.opened
      return m
    },
  })
  const { setup } = treeSetup({}, { hooks: [count] })
  const project = withAgentHooks(setup, { asker: ["count"] })
  const prompts = (project.prompts ?? []).map((prompt) =>
    prompt.name === "notes"
      ? definePrompt({
          ...prompt,
          variables: [{ name: "AUDIT_OPTION", type: "text", description: "Optional text setting", required: false }],
        })
      : prompt,
  )
  const config = ConfigProvider.make((path) =>
    path.includes("AUDIT_OPTION") ? Effect.promise(async () => undefined) : Effect.undefined,
  )
  return Effect.gen(function* () {
    const { live, id } = yield* family
    const write = live.injectMessage({ role: "user", content: "public message" })
    try {
      yield* Effect.promise(() => reached(hooked, write, "target hook"))
      yield* ThreadStore.use((threads) => threads.setAgent(id, "notes", {}, external, null))
    } finally {
      resume.release()
    }
    const reply = yield* Effect.promise(() => write)
    expect({ calls, content: reply.content }).toEqual({ calls: 1, content: "public message" })
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.provide(makeLayer({ ...project, prompts })),
  )
})

it.effect("B8 C40: the producer waiting notice uses the relayed member label", () => {
  const entered = gate()
  const release = gate()
  const notice = gate()
  let operation: string | undefined
  const worker = defineTool({
    description: "Wait for the release",
    execute: async () => {
      entered.release()
      await release.opened
      return ok("done")
    },
  })
  return Effect.gen(function* () {
    const { live, ref } = yield* family
    const result = live.invokeTool("worker", {})
    const supervisor = yield* ThreadSupervisor
    try {
      yield* Effect.promise(() => reached(entered, result, "producer"))
      yield* supervisor.abort(ref)
      yield* TestClock.adjust("1 millis")
      const sender = yield* Effect.forkChild(
        supervisor.send(ref, "public message", {
          onWaiting: (holder) =>
            Effect.sync(() => {
              operation = holder.kind === "local" ? holder.operation : undefined
              notice.release()
            }),
        }),
      )
      yield* Effect.promise(() => reached(notice, result, "producer waiting notice"))
      release.release()
      yield* Fiber.join(sender)
    } finally {
      release.release()
      yield* Effect.promise(() => result)
    }
    expect(operation).toBe(`invokeTool on thread ${ref}`)
  }).pipe(Effect.provide(treeSetup({}, { tools: { worker } }).layer))
})

for (const kind of ["create", "handoff"] as const) {
  it.effect(`B10 C42: an abort retains the direct claim until the ${kind} requiredSchema settles`, () => {
    const entered = gate()
    const release = gate()
    const { setup } = treeSetup()
    const agents = (setup.agents ?? []).map((a) =>
      a.name === "asker"
        ? defineAgent({ ...a, sideA: { prompt: "asker", subagents: [{ agent: "notes" }] } })
        : a.name === "notes" && kind === "handoff"
          ? defineAgent({ ...a, name: "auditRecipient", exposeAsTool: true })
          : a,
    )
    const prompts = (setup.prompts ?? []).map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            requiredSchema: z.object({}).refine(async () => {
              entered.release()
              await release.opened
              return true
            }),
          })
        : p,
    )
    return Effect.gen(function* () {
      const { ref, live } = yield* family
      const result = live.invokeTool(
        kind === "create" ? "subagent_create" : "auditRecipient",
        kind === "create" ? { agent: "notes", name: "item", arguments: {} } : {},
      )
      let state: unknown
      try {
        yield* Effect.promise(() => reached(entered, result, "requiredSchema"))
        yield* ThreadSupervisor.use((s) => s.abort(ref))
        yield* TestClock.adjust("1 millis")
        state = (yield* row(ref))?.run_state
      } finally {
        release.release()
        yield* Effect.promise(() => result)
      }
      expect(state).toBe("running")
    }).pipe(Effect.provide(makeLayer({ ...setup, agents, prompts })))
  })
}

for (const caller of ["crossed", "local"] as const) {
  it.effect(
    caller === "crossed"
      ? "B12 C40: a crossed create stores the projected row when its caller learns a value during validation"
      : "control B12: a local create still refuses when its caller learns a value during validation",
    () => {
      const entered = gate()
      const release = gate()
      const { setup } = treeSetup()
      const agents = (setup.agents ?? []).map((a) =>
        a.name === "asker"
          ? defineAgent({
              ...a,
              sideA: { prompt: "asker", subagents: [{ agent: "notes" }] },
            })
          : a,
      )
      const prompts = (setup.prompts ?? []).map((p) =>
        p.name === "notes"
          ? definePrompt({
              ...p,
              requiredSchema: z.object({ label: z.string() }).refine(async () => {
                entered.release()
                await release.opened
                return true
              }),
            })
          : p,
      )
      return Effect.gen(function* () {
        const { live, own, ref, root } = yield* family
        const result = (caller === "crossed" ? live : own).invokeTool("subagent_create", {
          agent: "notes",
          name: "item",
          arguments: { label: "version one" },
        })
        try {
          yield* Effect.promise(() => reached(entered, result, "child validation"))
          yield* Effect.promise(() =>
            (caller === "crossed" ? root : own).setEnv("VERSION", "version one", { type: "secret" }),
          )
        } finally {
          release.release()
        }
        const reply = yield* Effect.promise(() => result)
        const rows = yield* SubagentStore.use((children) => children.list(ref))
        expect({
          status: reply.status,
          error: reply.error,
          arguments: rows.map((child) => JSON.parse(child.creation_arguments ?? "null")),
        }).toEqual(
          caller === "crossed"
            ? { status: "success", arguments: [{ label: "[redacted]" }] }
            : { status: "error", error: expect.stringContaining("Call subagent_create again"), arguments: [] },
        )
      }).pipe(Effect.provide(makeLayer({ ...setup, agents, prompts })))
    },
  )
}

// A provider that waits everywhere makes the transaction miss, so the create derives outside it and runs again.
for (const waits of ["in a transaction", "everywhere"] as const) {
  it.effect(
    `B6 C41: a singleton continuation derives its recipient outside the write transaction when configuration waits ${waits}`,
    () => {
      const { setup } = treeSetup()
      const agents = (setup.agents ?? []).map((a) =>
        a.name === "asker"
          ? defineAgent({
              ...a,
              sideA: { prompt: "asker", subagents: [{ agent: "asker", blocking: true, maxInstances: 1 }] },
            })
          : a,
      )
      const prompts = (setup.prompts ?? []).map((p) =>
        p.name === "notes"
          ? definePrompt({
              ...p,
              variables: [{ name: "AUDIT_OPTION", type: "text", description: "Fixture setting", required: false }],
            })
          : p,
      )
      let inTransaction = Effect.succeed(false)
      let armed = false
      const entered = gate()
      const release = gate()
      let held = false
      let created = 0
      const stores = Layer.effect(
        SubagentStore,
        Effect.gen(function* () {
          const children = yield* SubagentStore
          return {
            ...children,
            create: <E, R>(...args: Parameters<typeof children.create<E, R>>) =>
              Effect.tap(children.create(...args), () =>
                Effect.sync(() => {
                  created++
                  entered.release()
                }),
              ),
          }
        }),
      ).pipe(Layer.provideMerge(inMemory))
      const config = ConfigProvider.make((path) =>
        !armed || !path.includes("AUDIT_OPTION")
          ? Effect.undefined
          : Effect.flatMap(inTransaction, (inside) =>
              inside
                ? Effect.promise(async () => {
                    held = true
                    entered.release()
                    await release.opened
                    return undefined
                  })
                : waits === "everywhere"
                  ? Effect.promise(async () => undefined)
                  : Effect.undefined,
            ),
      )
      return Effect.gen(function* () {
        const { live, ref } = yield* family
        const child = yield* seedChild(ref)
        yield* ThreadStore.use((threads) => threads.setAgent(child.id, "notes", {}, external, null))
        const sql = yield* SqlClient
        inTransaction = Effect.map(Effect.serviceOption(sql.transactionService), Option.isSome)
        armed = true
        const pending = live.invokeTool("subagent_create", { agent: "asker", name: "item", arguments: {} })
        try {
          yield* Effect.promise(() => Promise.race([entered.opened, pending]))
        } finally {
          armed = false
          release.release()
          yield* ThreadSupervisor.use((supervisor) => supervisor.abort(ref))
          yield* TestClock.adjust("251 millis")
          yield* Effect.promise(() => pending)
        }
        expect({ held, created, children: (yield* SubagentStore.use((store) => store.list(ref))).length }).toEqual({
          held: false,
          created: 1,
          children: 1,
        })
      }).pipe(
        Effect.provideService(ConfigProvider.ConfigProvider, config),
        Effect.provide(makeLayer({ ...setup, agents, prompts }, { stores })),
      )
    },
  )
}

// The by-name variable read between setup and entry is the positive witness in relayed-call-context.test.ts.
for (const stage of ["call gate", "initialization decision", "lifecycle registry read", "receipt read"] as const) {
  it.effect(`B9 C42: a deadline releases the caller and target while the ${stage} is suspended`, () => {
    const reading = gate()
    const release = gate()
    let armed = false
    let claimed = false
    let target = ""
    let outcome = "pending"
    let receipt: Promise<string> | undefined
    const hold = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      Effect.andThen(
        Effect.promise(() => {
          reading.release()
          return release.opened
        }),
        effect,
      )
    const worker = defineTool({ description: "Finish", execute: async () => ok("done") })
    const relay = defineTool({
      description: "Call the worker",
      execute: async (s) => {
        const child = await firstChild(s)
        armed = true
        receipt = attempt(() => child.invokeTool(stage === "lifecycle registry read" ? "subagents" : "worker", {}))
        outcome = await receipt
        return ok(outcome)
      },
    })
    const { setup } = treeSetup()
    const agents = (setup.agents ?? []).map((a) =>
      a.name === "asker" ? defineAgent({ ...a, sideA: { prompt: "asker", subagents: [{ agent: "notes" }] } }) : a,
    )
    const stores = Layer.mergeAll(
      Layer.effect(
        RunStore,
        Effect.gen(function* () {
          const runs = yield* RunStore
          return {
            ...runs,
            readGate: (...args: Parameters<typeof runs.readGate>) =>
              Effect.suspend(() =>
                armed && stage === "call gate" && args[0] === target
                  ? hold(runs.readGate(...args))
                  : runs.readGate(...args),
              ),
            fullSet: (origin: Parameters<typeof runs.fullSet>[0]) =>
              armed && stage === "receipt read" ? hold(runs.fullSet(origin)) : runs.fullSet(origin),
            claimDirect: (...args: Parameters<typeof runs.claimDirect>) =>
              Effect.tap(runs.claimDirect(...args), () =>
                Effect.sync(() => {
                  if (armed && args[0] === target) claimed = true
                }),
              ),
          }
        }),
      ),
      Layer.effect(
        ThreadStore,
        Effect.gen(function* () {
          const threads = yield* ThreadStore
          return {
            ...threads,
            getThread: (id: string) =>
              Effect.suspend(() => {
                const read = threads.getThread(id)
                return armed && claimed && stage === "initialization decision" && id === target ? hold(read) : read
              }),
          }
        }),
      ),
      Layer.effect(
        SubagentStore,
        Effect.gen(function* () {
          const children = yield* SubagentStore
          return {
            ...children,
            list: (id: string) =>
              Effect.suspend(() => {
                const read = children.list(id)
                return armed && claimed && stage === "lifecycle registry read" && id === target ? hold(read) : read
              }),
          }
        }),
      ),
    ).pipe(Layer.provideMerge(inMemory))
    return Effect.gen(function* () {
      const { root, own, ref } = yield* family
      target = ref
      expect(yield* Effect.promise(() => own.invokeTool("worker", {}))).toEqual(ok("done"))
      expect((yield* row(ref))?.initialized_at).toEqual(expect.any(Number))
      const parent = root.invokeTool("relay", {})
      let snapshot: unknown
      try {
        yield* Effect.promise(() => reached(reading, parent, stage))
        yield* TestClock.adjust("101 millis")
        snapshot = { caller: outcome, target: (yield* row(ref))?.run_state }
      } finally {
        armed = false
        release.release()
        yield* Effect.promise(() => parent)
        yield* Effect.promise(() => Promise.resolve(receipt))
      }
      expect(snapshot).toEqual({ caller: "HandleExpired", target: "idle" })
    }).pipe(
      Effect.provide(
        makeLayer(
          { ...setup, agents, tools: { relay, worker } },
          {
            stores,
            toolTimeout: (name) => (name === "relay" ? Duration.millis(100) : undefined),
          },
        ),
      ),
    )
  })
}

// Fix round 2 of the M3b-6c build: the recheck's probes for the findings it fixes.

for (const position of [
  "before_create_message",
  "after_create_message",
  "before_update_message",
  "after_update_message",
] as const) {
  it.effect(`Recheck 1 B1 C38: a memo miss between two ${position} hooks preserves both deliveries`, () => {
    const first = gate()
    const resume = gate()
    const record = (id: string) => {
      let count = 0
      const update = async (state: ThreadState) => {
        await state.setValue(id, ++count)
        if (id === "count") {
          first.release()
          await resume.opened
        }
      }
      return position === "before_update_message"
        ? defineHook({
            id,
            hook: position,
            execute: async (state, _id, patch) => {
              await update(state)
              return patch
            },
          })
        : defineHook({
            id,
            hook: position,
            execute: async (state, message) => {
              await update(state)
              return message
            },
          })
    }
    const count = record("count")
    const finish = record("finish")
    const { setup } = treeSetup({}, { hooks: [count, finish] })
    const project = withAgentHooks(setup, { asker: ["count", "finish"] })
    const prompts = (project.prompts ?? []).map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            variables: [{ name: "SETTING", type: "text", description: "Async setting", required: false }],
          })
        : p,
    )
    const config = ConfigProvider.make((path) =>
      path.includes("SETTING") ? Effect.promise(async () => undefined) : Effect.undefined,
    )
    return Effect.gen(function* () {
      const { live, id, own } = yield* family
      const seed = position.includes("update")
        ? yield* Effect.promise(() => own.injectMessage({ role: "user", content: "initial message" }))
        : undefined
      const write = seed
        ? live.updateMessage(seed.id, { content: "one message" })
        : live.injectMessage({ role: "user", content: "one message" })
      try {
        yield* Effect.promise(() => reached(first, write, "first hook"))
        yield* ThreadStore.use((t) => t.setAgent(id, "notes", {}, external, null))
      } finally {
        resume.release()
      }
      const reply = yield* Effect.promise(() => write)
      expect({
        content: reply.content,
        rows: (yield* Effect.promise(() => own.getMessages())).messages.length,
        first: yield* Effect.promise(() => own.getValue("count")),
        second: yield* Effect.promise(() => own.getValue("finish")),
      }).toEqual({ content: "one message", rows: 1, first: 1, second: 1 })
    }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, config),
      Effect.provide(makeLayer({ ...project, prompts })),
    )
  })
}

for (const exit of ["success", "rejection", "publication"] as const) {
  it.effect(`Recheck 3 C41: the fourth declaration miss is final on ${exit}`, () => {
    const identities = ["recipient1", "recipient2", "recipient3", "recipient4"]
    let reads = 0
    let calls = 0
    let caller = ""
    const worker = defineTool({ description: "Record entry", execute: async () => ok(String(++calls)) })
    const { setup } = treeSetup({}, { tools: { worker } })
    const agents = [
      ...(setup.agents ?? []),
      ...identities.map((name) => defineAgent({ name, sideA: { prompt: "notes" }, sideB: { human: true } })),
    ]
    const prompts = (setup.prompts ?? []).map((p) =>
      p.name === "notes"
        ? definePrompt({
            ...p,
            variables: [{ name: "SETTING", type: "text", description: "Async setting", required: false }],
          })
        : p,
    )
    const config = ConfigProvider.make((path) =>
      path.includes("SETTING") ? Effect.promise(async () => undefined) : Effect.undefined,
    )
    const stores = Layer.effect(
      RunStore,
      Effect.gen(function* () {
        const runs = yield* RunStore
        const threads = yield* ThreadStore
        const rotate = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          Effect.gen(function* () {
            const name = identities[reads++]
            if (name) yield* Effect.orDie(threads.setAgent(caller, name, {}, external, null))
            return yield* effect
          })
        return {
          ...runs,
          returnResult: (...args: Parameters<typeof runs.returnResult>) =>
            exit === "publication" ? rotate(runs.returnResult(...args)) : runs.returnResult(...args),
          fullSet: (...args: Parameters<typeof runs.fullSet>) =>
            exit === "success" ? rotate(runs.fullSet(...args)) : runs.fullSet(...args),
          refuseHeld: (...args: Parameters<typeof runs.refuseHeld>) =>
            exit === "rejection" ? rotate(runs.refuseHeld(...args)) : runs.refuseHeld(...args),
        }
      }),
    ).pipe(Layer.provideMerge(inMemory))
    return Effect.gen(function* () {
      const { id, ref, live } = yield* family
      caller = id
      const input: Record<string, unknown> = {}
      if (exit === "rejection") input.loop = input
      const result = yield* Effect.promise(() => attempt(() => live.invokeTool("worker", input)))
      const target = yield* row(ref)
      expect({ result, reads, calls, state: target?.run_state, reason: target?.run_reason }).toMatchObject({
        result: "DeclarationsPending",
        reads: 4,
        calls: exit === "rejection" ? 0 : 1,
        state: "idle",
        ...(exit === "rejection" ? {} : { reason: "direct_tool" }),
      })
    }).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, config),
      Effect.provide(makeLayer({ ...setup, agents, prompts }, { stores })),
    )
  })
}

it.effect("Recheck 4 C41: a singleton continuation stops after four consecutive recipient misses", () => {
  const admitted = gate()
  const identities = ["recipient1", "recipient2", "recipient3", "recipient4"]
  let child = ""
  let attempts = 0
  const { setup } = treeSetup()
  const agents = [
    ...(setup.agents ?? []).map((a) =>
      a.name === "asker"
        ? defineAgent({
            ...a,
            sideA: { prompt: "asker", subagents: [{ agent: "asker", blocking: true, maxInstances: 1 }] },
          })
        : a,
    ),
    ...identities.map((name) => defineAgent({ name, sideA: { prompt: "notes" }, sideB: { human: true } })),
  ]
  const prompts = (setup.prompts ?? []).map((p) =>
    p.name === "notes"
      ? definePrompt({
          ...p,
          variables: [{ name: "SETTING", type: "text", description: "Async setting", required: false }],
        })
      : p,
  )
  const config = ConfigProvider.make((path) =>
    path.includes("SETTING") ? Effect.promise(async () => undefined) : Effect.undefined,
  )
  const stores = Layer.effect(
    SubagentStore,
    Effect.gen(function* () {
      const subagents = yield* SubagentStore
      const threads = yield* ThreadStore
      return {
        ...subagents,
        create: <E, R>(...args: Parameters<typeof subagents.create<E, R>>) =>
          Effect.gen(function* () {
            const next = identities[attempts++]
            if (next) yield* Effect.orDie(threads.setAgent(child, next, {}, external, null))
            const result = yield* subagents.create(...args)
            admitted.release()
            return result
          }),
      }
    }),
  ).pipe(Layer.provideMerge(inMemory))
  return Effect.gen(function* () {
    const { ref, live } = yield* family
    child = (yield* seedChild(ref)).id
    const entries = yield* recordAdmissions
    const call = live.invokeTool("subagent_create", { agent: "asker", name: "one", arguments: {} })
    const outcome = attempt(() => call)
    try {
      yield* Effect.promise(() => Promise.race([admitted.opened, outcome]))
      const messages = (yield* entries(child)).filter((r) => r.kind === "message")
      expect({ attempts, admissions: messages.length }).toEqual({ attempts: 4, admissions: 0 })
    } finally {
      yield* ThreadSupervisor.use((s) => s.abort(ref))
      yield* TestClock.adjust("251 millis")
      yield* Effect.promise(() => outcome)
    }
  }).pipe(
    Effect.provideService(ConfigProvider.ConfigProvider, config),
    Effect.provide(makeLayer({ ...setup, prompts, agents }, { stores })),
  )
})

it.effect("Recheck 5 C41: resolving a fresh child's instance transfer leaves the database available", () => {
  const resolving = gate()
  const resume = gate()
  const { setup } = treeSetup()
  const agents = (setup.agents ?? []).map((a) =>
    a.name === "asker"
      ? defineAgent({
          ...a,
          sideA: { prompt: "asker", subagents: [{ agent: "notes", scopedEnv: ["SETTING"] }] },
        })
      : a,
  )
  let inside = Effect.succeed(false)
  const config = ConfigProvider.make((path) =>
    !path.includes("SETTING")
      ? Effect.undefined
      : Effect.flatMap(inside, (inTransaction) =>
          inTransaction
            ? Effect.promise(async () => {
                resolving.release()
                await resume.opened
                return ConfigProvider.makeValue("fixture setting")
              })
            : Effect.succeed(ConfigProvider.makeValue("fixture setting")),
        ),
  )
  return Effect.gen(function* () {
    const { ref, live } = yield* family
    const sql = yield* SqlClient
    inside = Effect.map(Effect.serviceOption(sql.transactionService), Option.isSome)
    const call = live.invokeTool("subagent_create", { agent: "notes", name: "one", arguments: {} })
    try {
      const observed = yield* Effect.promise(() =>
        Promise.race([resolving.opened.then(() => "held transaction"), call.then((r) => r.status)]),
      )
      if (observed === "held transaction") {
        let read = false
        const sibling = yield* Effect.forkChild(
          Effect.tap(row(ref), () =>
            Effect.sync(() => {
              read = true
            }),
          ),
          { startImmediately: true },
        )
        yield* TestClock.adjust("1 millis")
        const completedWhileResolving = read
        resume.release()
        yield* Fiber.join(sibling)
        expect({ observed, completedWhileResolving }).toEqual({ observed: "success", completedWhileResolving: true })
      } else expect(observed).toBe("success")
    } finally {
      resume.release()
      yield* Effect.promise(() => call)
    }
  }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, config), Effect.provide(makeLayer({ ...setup, agents })))
})
