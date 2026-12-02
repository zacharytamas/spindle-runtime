import { expect, it } from "@effect/vitest"
import { defineAgent, defineHook, definePrompt, defineTool, type ThreadState } from "@standardagents/spec"
import { Effect, Fiber, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { attempt, gate, ok } from "#conformance/scenarios/harness.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import {
  toolCall as call,
  childHandle,
  createCall,
  createChild,
  invoke,
  row,
  seedChild,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

it.effect(
  "rule 25 children stays a snapshot across a tool's create and a later handle sees every registry field",
  () => {
    const snapshot = defineTool({
      description: "Compare snapshots",
      execute: async (s: ThreadState) => {
        const before = [...s.children]
        const created = await s.invokeTool(
          "subagent_create",
          createCall("work_notes", "journal", { purpose: "experiment" }).arguments,
        )
        return ok(JSON.stringify({ before, after: s.children, created }))
      },
    })
    const { layer } = treeSetup({}, { tools: { snapshot } })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const result = yield* invoke(id, "snapshot")
      expect.assert(result.result, result.error)
      const observed = JSON.parse(result.result)
      expect(observed).toMatchObject({ before: [], after: [], created: { status: "success" } })
      const { reference } = JSON.parse(observed.created.result)
      yield* settled(reference)
      const child = (yield* stateAtRest(id)).children[0]
      expect(child).toMatchObject({
        reference,
        relationship: "work_notes",
        name: "notes",
        title: "notes title",
        description: "Work notebook",
        blocking: false,
        threadName: "journal",
        initialArguments: { purpose: "experiment" },
        createdAt: expect.any(Number),
        status: "awaiting_human",
        parentCommunication: "implicit",
        statusText: null,
      })
      expect(child?.spawnGroupId).toBeUndefined()
    }).pipe(Effect.provide(layer))
  },
)
it.effect("rule 26 handles navigate direct parent and child edges only and have no execution", () => {
  const base = treeSetup().setup
  const layer = makeLayer({
    ...base,
    agents: (base.agents ?? []).map((agent) =>
      agent.name === "asker"
        ? defineAgent({ ...agent, sideA: { prompt: "asker", subagents: [{ agent: "notes" }] } })
        : agent,
    ),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const other = yield* createThread("assistant")
    const foreign = yield* createChild(other.id, "asker")
    const child = yield* createChild(id, "asker")
    yield* settled(child)
    const grandchild = yield* createChild(child, "notes")
    const root = yield* stateAtRest(id)
    const rest = yield* Effect.promise(() => childHandle(root, child))
    expect([rest.threadId, rest.execution]).toEqual([child, null])
    expect(yield* Effect.promise(() => rest.getParentThread())).toMatchObject({ threadId: id, execution: null })
    expect(yield* Effect.promise(() => root.getParentThread())).toBeNull()
    for (const invalid of [foreign, grandchild, crypto.randomUUID()])
      expect(yield* Effect.promise(() => root.getChildThread(invalid))).toBeNull()
  }).pipe(Effect.provide(layer))
})
it.effect(
  "rules 20, 27 and 28 relayed calls write the target with the caller role and provenance and refuse session and attachment operations",
  () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const root = yield* stateAtRest(id)
      const child = yield* Effect.promise(() => childHandle(root, ref))
      const target = yield* stateAtRest(ref)
      yield* Effect.promise(async () => {
        await child.setValue("relayed", "written")
        expect(await target.getValue("relayed")).toBe("written")
        expect(await root.getValue("relayed")).toBeNull()
        await child.queueMessage({ role: "user", content: "down" })
        await child.queueMessage({ role: "assistant", content: "queued" })
        const parent = await target.getParentThread()
        expect.assert(parent)
        await parent.queueMessage({ role: "assistant", content: "up" })
        await expect(child.stopSession()).rejects.toMatchObject({
          _tag: "InvalidArguments",
          message: expect.stringContaining("another thread"),
        })
        await expect(child.notifyParent("no")).rejects.toMatchObject({
          _tag: "InvalidArguments",
          message: expect.stringContaining("another thread"),
        })
        for (const member of ["setStatus", "notifyParent"] as const)
          await expect(target[member]("")).rejects.toMatchObject({
            _tag: "InvalidArguments",
            message: expect.stringContaining("non-empty"),
          })
        const attachment = {
          role: "user",
          content: "attachment",
          attachments: [{ type: "file", id: "f", path: "/a", name: "a", mimeType: "text/plain", size: 1 }],
        } as const
        const input = { ...attachment, attachments: [...attachment.attachments] }
        await expect(child.queueMessage(input)).rejects.toThrow("M3b-4")
      })
      yield* settled(ref)
      yield* settled(id)
      const down = (yield* storedMessages(ref)).messages.filter((m) =>
        ["down", "queued", "attachment"].includes(m.content ?? ""),
      )
      expect(down).toMatchObject([
        { role: "user", content: "down", metadata: { forwarded_from: id } },
        { role: "assistant", content: "queued", metadata: { forwarded_from: id } },
      ])
      expect((yield* storedMessages(id)).messages.find((m) => m.content === "up")).toMatchObject({
        role: "assistant",
        subagent_id: ref,
        metadata: { subagent_id: ref },
      })
      yield* RunStore.use((s) => s.terminate(ref, external))
      yield* Effect.promise(() =>
        expect(child.setValue("relayed", "too late")).rejects.toMatchObject({ _tag: "ThreadTerminated" }),
      )
    }).pipe(Effect.provide(treeSetup().layer)),
)
it.effect(
  "rule 27 a parent hook's expiry fences a retained child handle but preserves its earlier admitted message",
  () => {
    let retained: ThreadState | undefined
    const hook = defineHook({
      id: "relay",
      hook: "before_create_message",
      execute: async (s, m) => {
        if (m.content === "begin") {
          const [entry] = s.children
          expect.assert(entry, "expected a child for the relayed write")
          retained = await childHandle(s, entry.reference)
          await retained.queueMessage({ role: "user", content: "admitted before expiry" })
        }
        return m
      },
    })
    const { layer } = treeSetup(
      { byModel: { asker: { responses: [{ text: "ready" }, { text: "taken" }] } } },
      { hooks: [hook], agent: { hooks: ["relay"] } },
    )
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const root = yield* stateAtRest(id)
      yield* Effect.promise(() => root.injectMessage({ role: "assistant", content: "begin" }))
      expect.assert(retained, "expected the hook to keep its handle")
      const handle = retained
      expect(yield* Effect.promise(() => attempt(() => handle.setValue("too_late", true)))).toBe("HandleExpired")
      yield* settled(ref)
      const target = yield* stateAtRest(ref)
      expect(yield* Effect.promise(() => target.getValue("too_late"))).toBeNull()
      expect((yield* storedMessages(ref)).messages.filter((m) => m.content === "admitted before expiry")).toMatchObject(
        [{ role: "user", metadata: { forwarded_from: id } }],
      )
    }).pipe(Effect.provide(layer))
  },
)
it.effect("rule 27 a parent flow lost during a relayed write refuses the write with FlowEnded", () => {
  const entered = gate(),
    release = gate(),
    finished = gate()
  let result = ""
  const writer = defineTool({
    description: "Wait for takeover",
    execute: async (s: ThreadState) => {
      const [entry] = s.children
      expect.assert(entry, "expected a child for the relayed write")
      const child = await childHandle(s, entry.reference)
      entered.release()
      await release.opened
      try {
        result = await attempt(() => child.setValue("lost", 1))
      } finally {
        finished.release()
      }
      return ok("finished")
    },
  })
  const { layer } = treeSetup(
    { byModel: { lead: { responses: [{ toolCalls: [call("writer")] }] } } },
    { tools: { writer } },
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const run = yield* Effect.forkScoped(sendMessage(id, "start"))
    yield* Effect.promise(() => entered.opened)
    try {
      yield* RunStore.use((s) => s.recoverThread(id, true))
    } finally {
      release.release()
    }
    yield* Effect.promise(() => finished.opened)
    expect(result).toBe("FlowEnded")
    const child = yield* stateAtRest(ref)
    expect(yield* Effect.promise(() => child.getValue("lost"))).toBeNull()
    yield* Fiber.await(run)
  }).pipe(Effect.provide(layer))
})
it.effect("rule C13 a create through a relayed handle is refused and creates nothing", () => {
  const base = treeSetup()
  const layer = makeLayer({
    ...base.setup,
    agents: (base.setup.agents ?? []).map((agent) =>
      agent.name === "asker"
        ? defineAgent({ ...agent, sideA: { prompt: "asker", subagents: [{ agent: "researcher" }] } })
        : agent,
    ),
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const root = yield* stateAtRest(id)
    const outcome = yield* Effect.promise(async () =>
      attempt(async () =>
        (await childHandle(root, ref)).invokeTool("subagent_create", {
          agent: "researcher",
          name: "g",
          arguments: { topic: "hold" },
        }),
      ),
    )
    expect(outcome).toBe("RelayedHandleUnsupported")
    const sql = yield* SqlClient
    expect(yield* sql`SELECT id FROM threads WHERE parent_id=${ref}`).toEqual([])
    expect(yield* sql`SELECT reference FROM subagents WHERE reference <> ${ref}`).toEqual([])
  }).pipe(Effect.provide(layer))
})
it.effect(
  "rules 29 and 30 preserve creation arguments across a compatible handoff and render creation keys ahead of handoff keys",
  () => {
    const seen: unknown[] = []
    const read = defineTool({
      description: "Read arguments",
      execute: async (s: ThreadState) => {
        seen.push(s.arguments)
        return ok("read")
      },
    })
    const script = {
      byModel: {
        researcher: {
          responses: [
            { toolCalls: [call("read")] },
            { toolCalls: [call("phase_worker", { phase: "review", topic: "handoff" })] },
          ],
        },
        phase_worker: { responses: [{ toolCalls: [call("read")] }, { text: "done" }] },
      },
    }
    const { setup, providers } = treeSetup(script, { tools: { read } })
    const env = (property: string) => ({ type: "env" as const, property })
    const text = (content: string) => ({ type: "text" as const, content })
    const include = { type: "include" as const, prompt: "shared" }
    const prompt = (name: string, model: string) => ({ name, model, toolDescription: name })
    const layer = makeLayer({
      ...setup,
      agents: [
        defineAgent({ name: "researcher", sideA: { prompt: "start", stopOnResponse: true }, sideB: { human: true } }),
        defineAgent({
          name: "phase_worker",
          exposeAsTool: true,
          toolDescription: "Move to review",
          sideA: { prompt: "phase" },
          sideB: { human: true },
        }),
      ],
      prompts: [
        definePrompt({
          ...prompt("start", "researcher"),
          requiredSchema: z.object({ topic: z.string(), label: z.string() }),
          prompt: [text("A="), env("topic"), include],
          tools: ["read", "phase_worker"],
        }),
        definePrompt({ ...prompt("shared", "researcher"), prompt: [text(" included="), env("topic")] }),
        definePrompt({
          ...prompt("phase", "phase_worker"),
          requiredSchema: z.strictObject({ phase: z.string(), topic: z.string() }),
          prompt: [text("phase="), env("phase"), text(" topic="), env("topic"), include],
          tools: ["read"],
        }),
      ],
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const args = { topic: "tides", label: "Tidal" }
      const child = yield* createChild(id, "researcher", "r1", args)
      yield* settled(child)
      const system = (name: "researcher" | "phase_worker") =>
        providers[name].requests.map((r) =>
          r.messages
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join(" "),
        )
      expect(system("researcher")).toEqual([
        expect.stringContaining("A=tides included=tides"),
        expect.stringContaining("A=tides included=tides"),
      ])
      expect(system("phase_worker")[0]).toContain("phase=review topic=tides included=tides")
      expect(seen).toEqual([args, args])
      const stored = yield* row(child)
      expect(JSON.parse(String(stored?.arguments))).toEqual({ phase: "review", topic: "handoff" })
      expect(JSON.parse(String(stored?.creation_arguments))).toEqual(args)
      const root = yield* stateAtRest(id)
      expect((yield* Effect.promise(() => childHandle(root, child))).arguments).toEqual(args)
    }).pipe(Effect.provide(layer))
  },
)
it.effect("rule 30 projects creation arguments into side B and included prompts without a side B schema", () => {
  const { setup, providers } = treeSetup({
    byModel: { researcher: { responses: [{ text: "request review" }, { text: "reviewed" }] } },
  })
  const layer = makeLayer({
    ...setup,
    agents: [
      defineAgent({
        name: "researcher",
        maxSessionTurns: 2,
        sideA: { prompt: "researcher", stopOnResponse: true },
        sideB: { prompt: "review", stopOnResponse: true },
      }),
    ],
    prompts: [
      ...(setup.prompts ?? []),
      definePrompt({
        name: "review",
        model: "researcher",
        toolDescription: "Review",
        prompt: [
          { type: "text", content: "B=" },
          { type: "env", property: "topic" },
          { type: "include", prompt: "included" },
        ],
      }),
      definePrompt({
        name: "included",
        model: "researcher",
        toolDescription: "Read topic",
        prompt: [
          { type: "text", content: " included=" },
          { type: "env", property: "topic" },
        ],
      }),
    ],
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id)
    yield* settled(ref)
    const requests = providers.researcher.requests
    expect(requests).toHaveLength(2)
    expect(
      requests[1]?.messages
        .filter((m) => m.role === "system")
        .map((m) => m.content)
        .join(" "),
    ).toContain("B=tides included=tides")
  }).pipe(Effect.provide(layer))
})
it.effect("rules 29 and 30 a nested prompt tool inside a child renders only its own call's inputs", () => {
  const base = treeSetup({
    byModel: {
      researcher: { responses: [{ toolCalls: [call("nested", { topic: "waves" })] }, { text: "done" }] },
      phase_worker: { responses: [{ text: "nested done" }] },
    },
  })
  const layer = makeLayer({
    ...base.setup,
    prompts: [
      ...(base.setup.prompts ?? []).map((prompt) =>
        prompt.name === "researcher" ? definePrompt({ ...prompt, tools: ["nested"] }) : prompt,
      ),
      definePrompt({
        name: "nested",
        toolDescription: "Nested",
        model: "phase_worker",
        requiredSchema: z.object({ topic: z.string() }),
        prompt: [
          { type: "text", content: "N=" },
          { type: "env", property: "topic" },
        ],
      }),
    ],
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id)
    yield* settled(ref)
    const [request] = base.providers.phase_worker.requests
    const system = request?.messages
      .filter((m) => m.role === "system")
      .map((m) => m.content)
      .join(" ")
    expect(system).toContain("N=waves")
    expect(system).not.toContain("tides")
  }).pipe(Effect.provide(layer))
})
it.effect("rule 23 an upward queueMessage stores the runtime's child reference and never a caller's subagent_id", () =>
  Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    const other = yield* createChild(id, "work_notes")
    yield* settled(ref)
    yield* settled(other)
    const child = yield* stateAtRest(ref)
    const root = yield* stateAtRest(id)
    yield* Effect.promise(async () => {
      const parent = await child.getParentThread()
      expect.assert(parent, "expected a handle on the parent")
      const up = { role: "user" as const, content: "up queued", subagent_id: other }
      await parent.queueMessage(up)
      const own = { role: "user" as const, content: "own queued", subagent_id: ref }
      await root.queueMessage(own)
    })
    yield* settled(id)
    const messages = (yield* storedMessages(id)).messages
    expect(messages.find((m) => m.content === "up queued")).toMatchObject({
      role: "user",
      subagent_id: ref,
      subagent_relationship: "asker",
      metadata: { subagent_id: ref },
    })
    expect(messages.find((m) => m.content === "own queued")).toMatchObject({ subagent_id: null })
  }).pipe(Effect.provide(treeSetup().layer)),
)
it.effect("rule 24 every message a caller or a hook receives carries the projection as of that read", () => {
  const hooked: unknown[] = []
  const observed: unknown[] = []
  const entered = gate(),
    release = gate()
  let reference: string | undefined
  // A relayed handle cannot inject (rule C1), so the parent's own hook names the child on its own write.
  const tag = defineHook({
    id: "tag",
    hook: "before_create_message",
    execute: async (_s, m) => (m.content === "up" && reference ? { ...m, subagent_id: reference } : m),
  })
  const record = defineHook({
    id: "record",
    hook: "after_create_message",
    execute: async (_s, m) => {
      if (m.content === "up") hooked.push([m.subagent_id, m.subagent_relationship])
    },
  })
  const observe = defineTool({
    description: "Read the cached history",
    execute: async (s: ThreadState) => {
      observed.push(s.execution?.messageHistory.find((m) => m.content === "up")?.subagent_status)
      return ok("observed")
    },
  })
  const { layer } = treeSetup(
    {
      byModel: {
        lead: {
          responses: [
            { toolCalls: [call("observe")] },
            async () => {
              entered.release()
              await release.opened
              return { toolCalls: [call("observe")] }
            },
            { text: "done" },
          ],
        },
      },
    },
    { tools: { observe }, hooks: [tag, record], agent: { hooks: ["tag", "record"] } },
  )
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    reference = ref
    const root = yield* stateAtRest(id)
    const injected = yield* Effect.promise(() => root.injectMessage({ role: "assistant", content: "up" }))
    expect(injected).toMatchObject({
      subagent_id: ref,
      subagent_relationship: "asker",
      subagent_status: "awaiting_human",
    })
    expect(hooked).toEqual([[ref, "asker"]])
    const run = yield* Effect.forkScoped(sendMessage(id, "go"))
    yield* Effect.promise(() => entered.opened)
    try {
      yield* RunStore.use((s) => s.terminate(ref, external))
    } finally {
      release.release()
    }
    yield* Fiber.join(run)
    expect(observed).toEqual(["awaiting_human", "terminated"])
  }).pipe(Effect.provide(layer))
})
it.effect("rule C13 a handoff through a relayed handle is refused and leaves the target's agent", () => {
  const base = treeSetup()
  const layer = makeLayer({
    ...base.setup,
    agents: [
      ...(base.setup.agents ?? []),
      defineAgent({
        name: "phase_worker",
        exposeAsTool: true,
        toolDescription: "Move to the next phase",
        sideA: { prompt: "phase" },
        sideB: { human: true },
      }),
    ],
    prompts: [
      ...(base.setup.prompts ?? []).map((prompt) =>
        prompt.name === "asker" ? definePrompt({ ...prompt, tools: ["phase_worker"] }) : prompt,
      ),
      definePrompt({
        name: "phase",
        model: "phase_worker",
        toolDescription: "phase",
        prompt: "Phase.",
        requiredSchema: z.object({ phase: z.string() }),
      }),
    ],
  })
  return Effect.gen(function* () {
    const { id } = yield* createThread("assistant")
    const ref = yield* createChild(id, "asker")
    yield* settled(ref)
    const before = yield* row(ref)
    const root = yield* stateAtRest(id)
    const outcomes = yield* Effect.promise(async () => {
      const child = await childHandle(root, ref)
      return [
        await attempt(() => child.invokeTool("phase_worker", { phase: "next" })),
        await attempt(() => child.runAgent("phase_worker")),
      ]
    })
    expect(outcomes).toEqual(["RelayedHandleUnsupported", "RelayedHandleUnsupported"])
    expect(yield* row(ref)).toMatchObject({ agent_id: before?.agent_id, arguments: before?.arguments })
    const sql = yield* SqlClient
    expect(yield* sql`SELECT seq FROM queue WHERE thread_id=${ref} AND kind='agent'`).toEqual([])
  }).pipe(Effect.provide(layer))
})

it.effect(
  "rules 25 and C14 uncached local and relayed children throw StoreBusy under contention and retry without orphan reads",
  () => {
    let completed = 0
    const observed = Layer.effect(
      SubagentStore,
      SubagentStore.use((store) =>
        Effect.succeed({
          ...store,
          list: (id: string) =>
            store.list(id).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  completed++
                }),
              ),
            ),
        }),
      ),
    )
    const stores = Layer.provideMerge(observed, inMemory)
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant"),
        child = yield* seedChild(id)
      const cached = yield* stateAtRest(id),
        snapshot = cached.children
      const local = yield* stateAtRest(id),
        childState = yield* stateAtRest(child.id)
      const remote = yield* Effect.promise(() => childState.getParentThread())
      expect.assert(remote)
      const initial = completed,
        entered = gate(),
        leave = gate(),
        sql = yield* SqlClient
      const lock = yield* Effect.forkScoped(
        sql.withTransaction(
          Effect.promise(async () => {
            entered.release()
            await leave.opened
          }),
        ),
      )
      yield* Effect.promise(() => entered.opened)
      try {
        expect(cached.children).toBe(snapshot)
        for (const state of [local, remote])
          expect(() => state.children).toThrow(
            expect.objectContaining({ _tag: "StoreBusy", code: "store_busy", member: "children" }),
          )
      } finally {
        leave.release()
        yield* Fiber.join(lock)
      }
      yield* Effect.yieldNow
      expect(completed).toBe(initial)
      for (const state of [local, remote]) expect(state.children.map((c) => c.reference)).toEqual([child.id])
      expect(completed).toBe(initial + 2)
    }).pipe(Effect.provide(makeLayer(treeSetup().setup, { stores })))
  },
)
