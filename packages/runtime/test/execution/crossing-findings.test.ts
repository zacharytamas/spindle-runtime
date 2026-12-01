import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, defineModel, definePrompt, defineTool, type ThreadState } from "@standardagents/spec"
import { Duration, Effect, Fiber, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { attempt, callsOf, gate, ok } from "#conformance/scenarios/harness.ts"
import { cross } from "#runtime/execution/authority.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { startRun } from "#runtime/scripts/store-fixtures.ts"
import { external, type WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import {
  childHandle,
  createChild,
  invoke,
  relationships,
  row,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

// GPT-6.2 Astra's design review of 56df693, findings 1 to 9. Each test fails at the commit before its fix.

// Queued work wakes its thread, and the run deletes each entry it takes, so the tests read what the run stored.
const queuedTools = (threadId: string) =>
  Effect.gen(function* () {
    yield* settled(threadId)
    return (yield* storedMessages(threadId)).messages
      .filter((m) => m.metadata?.queued === true)
      .map((m) => callsOf(m)[0]?.function.name)
  })

it.effect(
  "finding 1 rule C15 a relayed queueTool compares the resolved callables of uses, lifecycle tools included",
  () => {
    const outcomes: Record<string, string> = {}
    const relay = defineTool({
      description: "Queue tools on each child through its handle",
      uses: ["send", "subagent_create"],
      execute: async (s: ThreadState) => {
        for (const entry of s.children) {
          const child = await childHandle(s, entry.reference)
          for (const name of ["send", "subagents", "subagent_create"])
            outcomes[`${entry.relationship}:${name}`] = await attempt(() => child.queueTool(name, {}))
        }
        return ok("queued")
      },
    })
    const send = defineTool({ description: "The parent's send", execute: async () => ok("parent send") })
    const kidSend = defineTool({ description: "The child package's send", execute: async () => ok("kid send") })
    const kid = new ScriptedProvider([{ text: "kid reply" }])
    const base = treeSetup({}, { tools: { relay, send } })
    const layer = makeLayer({
      ...base.setup,
      side: { subagents: [...relationships, { agent: "kid/worker", as: "kid" }] },
      agents: (base.setup.agents ?? []).map((agent) =>
        agent.name === "asker"
          ? defineAgent({ ...agent, sideA: { prompt: "asker", stopOnResponse: true, subagents: [{ agent: "notes" }] } })
          : agent,
      ),
      packages: [
        {
          packageId: "kid",
          entryAgents: ["worker"],
          agents: [
            defineAgent({ name: "worker", sideA: { prompt: "worker", stopOnResponse: true }, sideB: { human: true } }),
          ],
          prompts: [definePrompt({ name: "worker", toolDescription: "worker", model: "kid", prompt: "Work." })],
          models: [defineModel({ name: "kid", model: "kid", provider: kid.factory })],
          tools: { send: kidSend },
        },
      ],
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const asker = yield* createChild(id, "asker")
      const worker = yield* createChild(id, "kid", "w1", {})
      yield* settled(asker)
      yield* settled(worker)
      const result = yield* invoke(id, "relay")
      expect(result, result.error).toMatchObject({ status: "success" })
      // The child package's send is a different tool from the parent's send, and subagents is not in uses.
      expect(outcomes).toMatchObject({
        "kid:send": "QueueRefused",
        "asker:send": "done",
        "asker:subagents": "QueueRefused",
        "asker:subagent_create": "done",
      })
      expect(yield* queuedTools(worker)).toEqual([])
      expect(yield* queuedTools(asker)).toEqual(["send", "subagent_create"])
    }).pipe(Effect.provide(layer))
  },
)

// A researcher whose side A schema is the given topic schema.
const researcherWith = (topic: z.ZodString) => {
  const base = treeSetup()
  return makeLayer({
    ...base.setup,
    prompts: (base.setup.prompts ?? []).map((prompt) =>
      prompt.name === "researcher" ? definePrompt({ ...prompt, requiredSchema: z.object({ topic }) }) : prompt,
    ),
  })
}

const children = (parentId: string) => SqlClient.use((sql) => sql`SELECT id FROM threads WHERE parent_id=${parentId}`)

it.effect("finding 2 rule 13 a local create validates the redacted snapshot of the parent's arguments", () => {
  const secret = "parent-secret-7731"
  const seen: Array<string> = []
  // Lowercase words only, so the raw value passes and its redaction does not.
  const topic = z.string().refine((value) => {
    seen.push(value)
    return /^[a-z0-9 -]+$/.test(value)
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    yield* Effect.promise(() => root.setEnv("PARENT_TOKEN", secret, { type: "secret" }))
    const result = yield* Effect.promise(() =>
      root.invokeTool("subagent_create", { agent: "researcher", name: "r", arguments: { topic: `about ${secret}` } }),
    )
    expect(seen.filter((value) => value.includes(secret))).toEqual([])
    expect(result).toMatchObject({ status: "error", error_code: "subagent_arguments_required" })
    expect(result.error_data).toEqual({ missing: [], invalid: ["topic"] })
    expect(yield* children(id)).toEqual([])
  }).pipe(Effect.provide(researcherWith(topic)))
})

it.effect("finding 2 rule 13 a create whose arguments gain a secret during validation creates nothing", () => {
  const late = "late-parent-secret-2208"
  const entered = gate()
  const release = gate()
  const topic = z.string().refine(async () => {
    entered.release()
    await release.opened
    return true
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const root = yield* stateAtRest(id)
    const pending = root.invokeTool("subagent_create", {
      agent: "researcher",
      name: "r",
      arguments: { topic: `about ${late}` },
    })
    yield* Effect.promise(() => entered.opened)
    try {
      yield* Effect.promise(() => root.setEnv("LATE_TOKEN", late, { type: "secret" }))
    } finally {
      release.release()
    }
    const result = yield* Effect.promise(() => pending)
    expect(result.status).toBe("error")
    expect(JSON.stringify(result)).not.toContain(late)
    expect(yield* children(id)).toEqual([])
  }).pipe(Effect.provide(researcherWith(topic)))
})

it.live(
  "finding 3 rule 19 after_subagent_created inherits the creating call's deadline on both of its handle paths",
  () => {
    const done = gate()
    const outcomes: Record<string, string> = {}
    const logs: Array<string> = []
    const spawn = defineTool({
      description: "Create a child under the tool time limit",
      execute: async (s: ThreadState) => s.invokeTool("subagent_create", { agent: "asker", name: "a1", arguments: {} }),
    })
    const observe = defineHook({
      id: "observe_child",
      hook: "after_subagent_created",
      execute: async (s, child) => {
        try {
          await new Promise((resolve) => setTimeout(resolve, 300))
          outcomes.lookup = await attempt(async () => {
            const looked = await s.getChildThread(child.threadId)
            await looked?.setValue("via_lookup", true)
          })
          outcomes.argument = await attempt(() => child.setValue("via_argument", true))
        } finally {
          done.release()
        }
      },
    })
    const base = treeSetup({}, { tools: { spawn }, hooks: [observe], agent: { hooks: ["observe_child"] } })
    const layer = makeLayer(base.setup, {
      logs,
      toolTimeout: (name) => (name === "spawn" ? Duration.millis(100) : undefined),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const result = yield* invoke(id, "spawn")
      expect(result.error).toContain("timed out")
      yield* Effect.promise(() => done.opened).pipe(Effect.timeout("5 seconds"))
      const [child] = (yield* children(id)) as Array<{ id: string }>
      expect.assert(child, "expected the create to commit before its hook")
      const state = yield* stateAtRest(child.id)
      const stored = yield* Effect.promise(async () => [
        await state.getValue("via_lookup"),
        await state.getValue("via_argument"),
      ])
      expect({ outcomes, stored }).toEqual({
        outcomes: { lookup: expect.not.stringMatching(/^done$/), argument: expect.not.stringMatching(/^done$/) },
        stored: [null, null],
      })
      expect(logs.join("\n")).toMatch(/observe_child \(after_subagent_created.*inherited deadline/s)
    }).pipe(Effect.provide(layer))
  },
)

const delivered = (threadId: string) =>
  Effect.gen(function* () {
    yield* settled(threadId)
    return (yield* storedMessages(threadId)).messages.map((m) => m.content)
  })

it.effect("finding 4 rule C18 a retained handle classifies env reads by its target's current agent", () => {
  const value = "plain-until-handoff-4471"
  const base = treeSetup()
  const layer = makeLayer({
    ...base.setup,
    agents: [
      ...(base.setup.agents ?? []),
      defineAgent({ name: "keeper", sideA: { prompt: "keeper", stopOnResponse: true }, sideB: { human: true } }),
    ],
    prompts: [
      ...(base.setup.prompts ?? []),
      definePrompt({
        name: "keeper",
        toolDescription: "keeper",
        model: "asker",
        prompt: "Keep it.",
        variables: [
          { name: "X_VALUE", type: "secret", required: false, description: "A value keeper treats as secret" },
        ],
      }),
    ],
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const own = yield* stateAtRest(ref)
    yield* Effect.promise(() => own.setEnv("X_VALUE", value, { type: "text" }))
    const root = yield* stateAtRest(id)
    const child = yield* Effect.promise(() => childHandle(root, ref))
    yield* Effect.promise(async () => {
      expect(await child.env("X_VALUE")).toBe(value)
      await root.queueMessage({ role: "user", content: `before ${value}` })
    })
    yield* ThreadStore.use((store) => store.setAgent(ref, "keeper", {}, external, null))
    yield* Effect.promise(async () => {
      expect(await child.env("X_VALUE")).toBe(value)
      await root.queueMessage({ role: "user", content: `after ${value}` })
    })
    const contents = yield* delivered(id)
    expect(contents).toEqual(expect.arrayContaining([`before ${value}`, "after [redacted]"]))
    expect(contents).not.toContain(`after ${value}`)
  }).pipe(Effect.provide(layer))
})

it.effect("finding 5 rule C4 a child or parent lookup runs no authored schema conversion", () => {
  let conversions = 0
  const args = z.object({ note: z.string().optional() })
  const convert = args.toJSONSchema.bind(args)
  Object.assign(args, {
    toJSONSchema: (...options: Parameters<typeof convert>) => {
      conversions += 1
      return convert(...options)
    },
  })
  const probe = defineTool({ description: "A tool with an authored schema", args, execute: async () => ok("probed") })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const root = yield* stateAtRest(id)
    const own = yield* stateAtRest(ref)
    const before = conversions
    yield* Effect.promise(async () => {
      const child = await childHandle(root, ref)
      expect(await child.getParentThread()).toMatchObject({ threadId: id })
      expect(await own.getParentThread()).toMatchObject({ threadId: id })
    })
    expect(conversions - before).toBe(0)
  }).pipe(Effect.provide(treeSetup({}, { tools: { probe } }).layer))
})

it.effect("finding 5 rule C1 definitions read through a handle are isolated from the live registry", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const root = yield* stateAtRest(id)
    const titles = yield* Effect.promise(async () => {
      const child = await childHandle(root, ref)
      const loaded = await child.loadAgent<{ title?: string; sideA: { stopOnResponse?: boolean } }>("asker")
      loaded.title = "edited through a handle"
      loaded.sideA.stopOnResponse = false
      const again = await child.loadAgent<{ title?: string; sideA: { stopOnResponse?: boolean } }>("asker")
      const fresh = await (await childHandle(root, ref)).loadAgent<{ title?: string }>("asker")
      return [again.title, again.sideA.stopOnResponse, fresh.title]
    })
    expect(titles).toEqual(["asker title", true, "asker title"])
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("finding 5 rule C16 a child whose hook binding is missing can still be looked up and terminated", () => {
  const base = treeSetup()
  const layer = makeLayer({
    ...base.setup,
    agents: (base.setup.agents ?? []).map((agent) =>
      agent.name === "asker" ? defineAgent({ ...agent, hooks: ["no_such_hook"] }) : agent,
    ),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const root = yield* stateAtRest(id)
    const terminated = yield* Effect.promise(async () => {
      const child = await childHandle(root, ref)
      await child.terminate()
      return child.terminated
    })
    expect(terminated).toEqual(expect.any(Number))
    expect(yield* row(ref)).toMatchObject({ terminated_at: terminated })
  }).pipe(Effect.provide(layer))
})

it.effect(
  "finding 6 rules C2 and C6 a retained local state's direct run learns into the tree's printing set at once",
  () => {
    const initSecret = "init-secret-6630"
    const toolSecret = "tool-secret-6631"
    const printing = new Set<string>()
    const seen: Record<string, boolean> = {}
    let attempts = 0
    const initialize = defineHook({
      id: "init_secret",
      hook: "after_thread_created",
      execute: async (state) => {
        if (++attempts === 1) throw new Error("first start failed")
        await state.setEnv("INIT_TOKEN", initSecret, { type: "secret" })
        seen.init = printing.has(initSecret)
      },
    })
    const learn = defineTool({
      description: "Learn a secret and look at the printing set",
      execute: async (state: ThreadState) => {
        await state.setEnv("TOOL_TOKEN", toolSecret, { type: "secret" })
        seen.tool = printing.has(toolSecret)
        return ok("learned")
      },
    })
    const base = treeSetup({}, { tools: { learn }, hooks: [initialize] })
    const layer = makeLayer({
      ...base.setup,
      agents: (base.setup.agents ?? []).map((agent) =>
        agent.name === "asker" ? defineAgent({ ...agent, hooks: ["init_secret"] }) : agent,
      ),
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const retained = yield* stateAtRest(ref)
      yield* ThreadSupervisor.use((supervisor) => supervisor.send(id, "replace the settings", { secrets: printing }))
      const result = yield* Effect.promise(() => retained.invokeTool("learn", {}))
      expect(result, result.error).toMatchObject({ status: "success" })
      expect(seen).toEqual({ init: true, tool: true })
      yield* Effect.promise(() => retained.queueMessage({ role: "user", content: `${initSecret} ${toolSecret}` }))
      expect(yield* delivered(ref)).toContain("[redacted] [redacted]")
    }).pipe(Effect.provide(layer))
  },
)

it.effect("finding 7 rule C14 a read through a handle checks every link's flow after a remote recovery", () => {
  const entered = gate()
  const release = gate()
  const finished = gate()
  const outcomes: Record<string, string> = {}
  const reader = defineTool({
    description: "Read through child handles after the lead's flow is taken over",
    execute: async (s: ThreadState) => {
      try {
        const [live, ended] = await Promise.all(s.children.map((entry) => childHandle(s, entry.reference)))
        expect.assert(live && ended, "expected two children")
        const stream = await ended.readFileStream("/note.txt")
        entered.release()
        await release.opened
        outcomes.getValue = await attempt(() => live.getValue("anything"))
        outcomes.children = await attempt(() => live.children)
        outcomes.terminated = await attempt(() => live.terminated)
        outcomes.arguments = await attempt(() => live.arguments)
        outcomes.terminatedRead = await attempt(() => ended.readFile("/note.txt"))
        outcomes.chunk = await attempt(() => stream?.[Symbol.asyncIterator]().next())
      } finally {
        finished.release()
      }
      return ok("read")
    },
  })
  const { layer } = treeSetup(
    { byModel: { lead: { responses: [{ toolCalls: [{ name: "reader", arguments: {} }] }] } } },
    { tools: { reader } },
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const live = yield* createChild(id, "asker")
    const ended = yield* createChild(id, "work_notes", "notes")
    yield* settled(live)
    yield* settled(ended)
    const own = yield* stateAtRest(ended)
    yield* Effect.promise(() => own.writeFile("/note.txt", "hello", "text/plain"))
    yield* RunStore.use((store) => store.terminate(ended, external))
    const run = yield* Effect.forkScoped(sendMessage(id, "start"))
    yield* Effect.promise(() => entered.opened)
    try {
      yield* RunStore.use((store) => store.recoverThread(id, true))
    } finally {
      release.release()
    }
    yield* Effect.promise(() => finished.opened)
    expect(outcomes).toEqual({
      getValue: "FlowEnded",
      children: "FlowEnded",
      terminated: "FlowEnded",
      arguments: "FlowEnded",
      terminatedRead: "FlowEnded",
      chunk: "FlowEnded",
    })
    yield* Fiber.await(run)
  }).pipe(Effect.provide(layer))
})

// An origin that holds for its first check and has expired by any later one, as a callback deadline that elapses while
// the transaction runs.
const expiresAfterFirstCheck = (): WriteOrigin => {
  let checks = 0
  return { kind: "handle", flowId: null, terminated: null, expired: () => checks++ > 0 }
}

it.effect("finding 7 rules C16 and C17 a relayed terminate and setValue check expiry last, before commit", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const runs = yield* RunStore
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const other = yield* threads.createThread({ agentId: "assistant" })
    const terminated = yield* Effect.result(runs.terminate(id, expiresAfterFirstCheck()))
    const written = yield* Effect.result(threads.setValue(other.id, "late", "value", expiresAfterFirstCheck()))
    expect([terminated, written].map((result) => (Result.isFailure(result) ? result.failure._tag : "done"))).toEqual([
      "HandleExpired",
      "HandleExpired",
    ])
    expect(yield* row(id)).toMatchObject({ terminated_at: null })
    expect(yield* threads.getValue(other.id, "late")).toBeNull()
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect("finding 7 rule C16 a terminate whose chain holds the target's own flow still commits", () =>
  Effect.gen(function* () {
    const threads = yield* ThreadStore
    const runs = yield* RunStore
    const { id } = yield* threads.createThread({ agentId: "assistant" })
    const flowId = crypto.randomUUID()
    yield* startRun(id, { holder: "test", flowId })
    const own: WriteOrigin = { kind: "handle", flowId, terminated: null, expired: () => false }
    const origin: WriteOrigin = {
      kind: "handle",
      flowId: null,
      terminated: null,
      expired: () => false,
      chain: [{ threadId: id, origin: own }],
    }
    const time = yield* runs.terminate(id, origin)
    expect(yield* row(id)).toMatchObject({ terminated_at: time, run_state: "idle" })
  }).pipe(Effect.provide(treeSetup().layer)),
)

it.effect(
  "finding 8 rule C9 admission keeps a human's text and redacts the same text from another thread's code",
  () => {
    const secret = "authorship-secret-8120"
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const root = yield* stateAtRest(id)
      yield* Effect.promise(() => root.setEnv("PARENT_TOKEN", secret, { type: "secret" }))
      const text = `same words ${secret}`
      yield* ThreadSupervisor.use((supervisor) => supervisor.send(ref, text))
      yield* Effect.promise(async () => (await childHandle(root, ref)).queueMessage({ role: "user", content: text }))
      yield* settled(ref)
      const contents = (yield* storedMessages(ref)).messages.map((m) => m.content)
      expect(contents).toEqual(expect.arrayContaining([text, "same words [redacted]"]))
    }).pipe(Effect.provide(treeSetup().layer))
  },
)

it.effect(
  "finding 8 rule C17 a relayed setValue checks its key first and prints no secret in an encoding error",
  () => {
    const secret = "kv-secret-8121"
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const root = yield* stateAtRest(id)
      yield* Effect.promise(() => root.setEnv("PARENT_TOKEN", secret, { type: "secret" }))
      const own = yield* stateAtRest(ref)
      const failures = yield* Effect.promise(async () => {
        const child = await childHandle(root, ref)
        await own.setValue("kept", "value")
        await child.setValue("kept", null)
        await own.setValue("dropped", "value")
        await child.setValue("dropped", undefined)
        const refusal = async (write: () => Promise<void>) =>
          write().then(
            () => "written",
            (error: { _tag?: string; message?: string }) => `${error._tag}: ${error.message}`,
          )
        return [
          await refusal(() => child.setValue(`key ${secret}`, "plain")),
          await refusal(() => child.setValue(`key ${secret}`, { fn: () => 1 })),
          await refusal(() => child.setValue("nested", { [secret]: { fn: () => 1 } })),
          await refusal(() => child.setValue("value", { deep: [`holds ${secret}`] })),
        ]
      })
      expect(failures.map((failure) => failure.split(":")[0])).toEqual([
        "SecretInValue",
        "SecretInValue",
        "ValueNotJson",
        "SecretInValue",
      ])
      expect(failures.filter((failure) => failure.includes(secret))).toEqual([])
      const sql = yield* SqlClient
      expect(yield* sql`SELECT key FROM kv WHERE thread_id=${ref}`).toEqual([])
    }).pipe(Effect.provide(treeSetup().layer))
  },
)

it.effect("finding 9 rule C4 a relayed control is bound to its authority's target, origin, and secret set", () => {
  const secret = "bound-secret-9905"
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const first = yield* createChild(id, "asker")
    const second = yield* createChild(id, "work_notes", "notes")
    yield* settled(first)
    yield* settled(second)
    const supervisor = yield* ThreadSupervisor
    const target = yield* ThreadStore.use((store) => store.getThread(first))
    const source = { threadId: id, origin: external, secrets: new Set([secret]) }
    const authority = yield* cross(source, target)
    // The control of another thread gives a control bound to the authority, which takes no origin and no secret set.
    const relayed = supervisor.control(second).relayed(authority)
    // A bound control cannot be handed another origin, such as external. Never called, only type-checked.
    // @ts-expect-error The bound queueMessage takes the input and a child reference only.
    const unbound = () => relayed.queueMessage({ role: "user", content: "unbound" }, newSecrets(), external)
    expect(unbound).toBeTypeOf("function")
    yield* relayed.queueMessage({ role: "user", content: `bound ${secret}` })
    expect(yield* delivered(first)).toContain("bound [redacted]")
    expect((yield* delivered(second)).filter((content) => content?.startsWith("bound"))).toEqual([])
  }).pipe(Effect.provide(treeSetup().layer))
})

it.effect("finding 6 rule C6 a direct run at rest redacts a value its tree's printing set already holds", () => {
  const printed = "printing-only-6640"
  const echo = defineTool({
    description: "Write a value into the thread's history",
    execute: async (state: ThreadState) => {
      await state.injectMessage({ role: "assistant", content: `echo ${printed}`, silent: true })
      return ok("echoed")
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const retained = yield* stateAtRest(id)
    yield* ThreadSupervisor.use((supervisor) => supervisor.send(id, "install", { secrets: new Set([printed]) }))
    const result = yield* Effect.promise(() => retained.invokeTool("echo", {}))
    expect(result, result.error).toMatchObject({ status: "success" })
    expect(yield* delivered(id)).toContain("echo [redacted]")
  }).pipe(Effect.provide(treeSetup({}, { tools: { echo } }).layer))
})

it.effect("finding 5 rule C1 copying a definition read through a handle invokes none of its getters", () => {
  let reads = 0
  const base = treeSetup()
  const agents = (base.setup.agents ?? []).map((agent) => {
    if (agent.name !== "asker") return agent
    const copy = defineAgent({ ...agent })
    Object.defineProperty(copy, "note", {
      enumerable: true,
      get: () => {
        reads += 1
        return "authored"
      },
    })
    return copy
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const root = yield* stateAtRest(id)
    const before = reads
    const loaded = yield* Effect.promise(async () =>
      (await childHandle(root, ref)).loadAgent<{ note?: string }>("asker"),
    )
    expect(reads - before).toBe(0)
    expect(loaded.note).toBe("authored")
  }).pipe(Effect.provide(makeLayer({ ...base.setup, agents })))
})
