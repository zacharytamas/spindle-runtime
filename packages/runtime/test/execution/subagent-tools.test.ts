import { expect, it } from "@effect/vitest"
import {
  defineAgent,
  defineHandler,
  defineHook,
  definePrompt,
  defineTool,
  type ThreadState,
} from "@standardagents/spec"
import { Effect } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import { attempt, ok, using } from "#conformance/scenarios/harness.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { external } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import {
  toolCall as call,
  createCall,
  createChild,
  invoke,
  registry,
  relationships,
  results,
  settled,
  treeSetup,
} from "#runtime/test/execution/tree-fixtures.ts"
import { makeLayer, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const lifecycle = ["subagents", "subagent_create", "subagent_message"]
const visible = ["researcher", "work_notes", "home_notes", "asker"]
const parent = () => createThread("assistant")
const empty = SqlClient.use((sql) => sql`SELECT id FROM threads WHERE parent_id IS NOT NULL`)
it.effect(
  "rules 8, 9, 11 and 13 append lifecycle tools in order and re-read optional flags for each request and call",
  () => {
    const flags = ["TrUe", "1", "YeS"]
    let root: ThreadState
    const flag = defineTool({
      description: "Advance flag",
      execute: async (s: ThreadState) => {
        const value = flags.shift()
        if (value === undefined) throw new Error("No flag value remains")
        await s.setEnv("HELPER_ON", value, { type: "text" })
        return ok("set")
      },
    })
    const steps = [
      ...Array.from({ length: 3 }, () => ({ toolCalls: [call("flag")] })),
      async () => {
        await root.setEnv("HELPER_ON", "off", { type: "text" })
        return { toolCalls: [createCall("helper")] }
      },
      { text: "done" },
    ]
    const { layer, providers } = treeSetup({ byModel: { lead: { responses: steps } } }, { tools: { flag } })
    return Effect.gen(function* () {
      const { id } = yield* parent()
      root = yield* stateAtRest(id)
      yield* sendMessage(id, "go")
      const requests = providers.lead.requests
      expect(requests).toHaveLength(5)
      for (const [index, request] of requests.entries()) {
        expect(request.tools?.map((t) => t.function.name)).toEqual(["flag", ...lifecycle])
        for (const name of ["subagent_create", "subagent_message"]) {
          expect(request.tools?.find((t) => t.function.name === name)?.function.parameters).toMatchObject({
            properties: { agent: { enum: index === 0 || index === 4 ? visible : [...visible, "helper"] } },
          })
        }
        expect(JSON.stringify(request.messages.filter((m) => m.role === "system"))).not.toMatch(
          /watcher|researcher|work_notes/,
        )
      }
      expect(yield* empty).toEqual([])
      expect((yield* results(id)).find((r) => r.name === "subagent_create")).toMatchObject({
        tool_status: "error",
        content: expect.stringContaining("relationship"),
      })
    }).pipe(Effect.provide(layer))
  },
)
it.effect("rules 8 and 11 a hidden-only side offers no lifecycle tools but code can create its hidden child", () => {
  const { layer, providers } = treeSetup({}, { side: { subagents: [{ agent: "watcher", hidden: true }] } })
  return Effect.gen(function* () {
    const { id } = yield* parent()
    yield* sendMessage(id, "go")
    expect(providers.lead.requests[0]?.tools?.map((t) => t.function.name) ?? []).toEqual([])
    yield* createChild(id, "watcher")
  }).pipe(Effect.provide(layer))
})
it.effect("rule 13 uses the relationship description or the child's toolDescription and enumerates aliases", () => {
  const { layer, providers } = treeSetup()
  return Effect.gen(function* () {
    const { id } = yield* parent()
    yield* sendMessage(id, "go")
    const tool = providers.lead.requests[0]?.tools?.find((t) => t.function.name === "subagent_create")
    expect(tool?.function.description).toContain("work_notes: Work notebook")
    expect(tool?.function.description).toContain("home_notes: notes description")
    expect(tool?.function.parameters).toMatchObject({
      properties: { agent: { enum: visible }, name: { type: "string", minLength: 1 }, arguments: { type: "object" } },
      required: ["agent", "name"],
    })
  }).pipe(Effect.provide(layer))
})
it.effect("rules 10 and 11 refuse undeclared, disabled and hidden model creates without writing a child", () => {
  const names = ["unlisted", "helper", "watcher"]
  const { layer } = treeSetup({
    byModel: { lead: { responses: [{ toolCalls: names.map((n) => createCall(n)) }, { text: "done" }] } },
  })
  return Effect.gen(function* () {
    const { id } = yield* parent()
    yield* sendMessage(id, "go")
    expect(yield* results(id)).toMatchObject(
      names.map((n) => ({
        tool_status: "error",
        content: expect.stringContaining(`${n} is not a relationship this side can use`),
      })),
    )
    expect(yield* empty).toEqual([])
    yield* createChild(id, "watcher")
  }).pipe(Effect.provide(layer))
})
it.effect(
  "rule 12 subagents returns eight fields in creation order and hides hidden entries only from the model",
  () => {
    const { layer, providers } = treeSetup({
      byModel: {
        notes: { responses: [{ text: "work" }, { text: "home" }] },
        lead: { responses: [{ toolCalls: [call("subagents")] }, { text: "done" }] },
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* parent()
      const children = []
      for (const agent of ["work_notes", "watcher", "home_notes"]) {
        const ref = yield* createChild(id, agent, agent, { memo: agent })
        yield* settled(ref)
        children.push({
          reference: ref,
          relationship: agent,
          agent: agent === "watcher" ? agent : "notes",
          name: agent,
          status: "awaiting_human",
          statusText: null,
          initialArguments: { memo: agent },
          createdAt: expect.any(Number),
        })
      }
      expect(yield* registry(id)).toEqual(children)
      yield* sendMessage(id, "list")
      for (const request of providers.lead.requests) {
        const system = request.messages.filter((message) => message.role === "system")
        expect(JSON.stringify(system)).not.toMatch(/work_notes|watcher|home_notes/)
        for (const child of children) expect(JSON.stringify(system)).not.toContain(child.reference)
      }
      const list = (yield* results(id)).find((m) => m.name === "subagents")
      expect(JSON.parse(list?.content ?? "null")).toEqual([children[0], children[2]])
    }).pipe(Effect.provide(layer))
  },
)
it.effect("rule 13 missing or empty names and missing or invalid child arguments create nothing", () => {
  const inputs = [
    { agent: "researcher", arguments: { topic: "t" } },
    { agent: "researcher", name: "", arguments: { topic: "t" } },
    { agent: "researcher", name: "r" },
    { agent: "researcher", name: "r", arguments: { topic: 2 } },
  ]
  const { layer } = treeSetup({
    byModel: { lead: { responses: [{ toolCalls: inputs.map((v) => call("subagent_create", v)) }, { text: "done" }] } },
  })
  return Effect.gen(function* () {
    const { id } = yield* parent()
    yield* sendMessage(id, "go")
    expect(yield* results(id)).toMatchObject([
      ...[0, 1].map(() => ({ tool_status: "error", content: expect.stringContaining("name") })),
      ...["missing", "invalid"].map((key) => ({
        tool_status: "error",
        metadata: { error_code: "subagent_arguments_required", error_data: { [key]: ["topic"] } },
      })),
    ])
    expect(yield* empty).toEqual([])
  }).pipe(Effect.provide(layer))
})
it.effect(
  "rule 15 refuses a second sibling create past maxInstances and accepts a replacement after termination",
  () => {
    const { layer } = treeSetup({
      byModel: {
        lead: {
          responses: [
            { toolCalls: [createCall("work_notes", "one"), createCall("work_notes", "two")] },
            { text: "done" },
          ],
        },
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* parent()
      yield* sendMessage(id, "go")
      const messages = yield* results(id)
      expect(messages.map((m) => m.tool_status).sort()).toEqual(["error", "success"])
      const created = messages.find((m) => m.tool_status === "success")
      expect.assert(created?.content)
      const ref = JSON.parse(created.content).reference
      const refusal = messages.find((m) => m.tool_status === "error")
      expect(refusal?.metadata?.error_code).toBe("subagent_max_instances")
      for (const word of ["1", ref, "subagent_message"]) expect(refusal?.content).toContain(word)
      expect(yield* empty).toEqual([{ id: ref }])
      yield* RunStore.use((s) => s.terminate(ref, external))
      expect(yield* createChild(id, "work_notes", "three")).not.toBe(ref)
    }).pipe(Effect.provide(layer))
  },
)
it.effect(
  "rules 17, 21 and 23 persist the initial user text or JSON, thread name and parent provenance, and start the child",
  () =>
    Effect.gen(function* () {
      const { id } = yield* parent()
      for (const [agent, args, name, content] of [
        ["researcher", { topic: "tides", label: "Tidal" }, "Tidal", "tides"],
        ["work_notes", { count: 2 }, "fallback", '{"count":2}'],
      ] as const) {
        const ref = yield* createChild(id, agent, "fallback", args)
        yield* settled(ref)
        expect((yield* stateAtRest(id)).children.find((c) => c.reference === ref)?.threadName).toBe(name)
        expect((yield* storedMessages(ref)).messages).toMatchObject([
          { role: "user", content, metadata: { forwarded_from: id } },
          { role: "assistant", content: expect.stringContaining("reply") },
        ])
      }
    }).pipe(Effect.provide(treeSetup().layer)),
)
it.effect("rule 14 messages only a live child of the specified relationship, using user role and forwarded_from", () =>
  Effect.gen(function* () {
    const { id } = yield* parent()
    const ref = yield* createChild(id, "work_notes")
    yield* settled(ref)
    const send = (agent: string, content: string) => invoke(id, "subagent_message", { agent, reference: ref, content })
    const sent = yield* send("work_notes", "continue")
    expect(sent.status).toBe("success")
    expect.assert(sent.result)
    expect(JSON.parse(sent.result)).toMatchObject({
      reference: ref,
      relationship: "work_notes",
      status: expect.any(String),
    })
    yield* settled(ref)
    expect((yield* storedMessages(ref)).messages).toContainEqual(
      expect.objectContaining({
        role: "user",
        content: "continue",
        metadata: expect.objectContaining({ forwarded_from: id }),
      }),
    )
    const before = (yield* storedMessages(ref)).messages
    for (const name of ["undeclared", "home_notes"]) expect((yield* send(name, "wrong")).status).toBe("error")
    yield* RunStore.use((s) => s.terminate(ref, external))
    expect((yield* send("work_notes", "terminated")).status).toBe("error")
    expect((yield* storedMessages(ref)).messages).toEqual(before)
    const sql = yield* SqlClient
    expect(yield* sql`SELECT seq FROM queue WHERE thread_id=${ref}`).toEqual([])
  }).pipe(
    Effect.provide(treeSetup({ byModel: { notes: { responses: [{ text: "first" }, { text: "second" }] } } }).layer),
  ),
)
it("rule 19 a throwing after_subagent_created sees the committed child with an at-rest handle and leaves the creation intact", async () => {
  const observations: unknown[] = []
  const hook = defineHook({
    id: "observe",
    hook: "after_subagent_created",
    execute: async (s, c) => {
      observations.push([s.threadId, c.threadId, c.execution, (await s.getChildThread(c.threadId))?.threadId])
      throw new Error("observer failed")
    },
  })
  const { setup } = treeSetup({}, { hooks: [hook], agent: { hooks: ["observe"] } })
  await using(spindleDriver, setup, async (session, id) => {
    const result = await (await session.state(id)).invokeTool("subagent_create", createCall().arguments)
    expect(result).toMatchObject({ status: "success" })
    expect.assert(result.result)
    const ref = JSON.parse(result.result).reference
    expect(observations).toEqual([[id, ref, null, ref]])
    expect((await session.state(id)).children.map((c) => c.reference)).toEqual([ref])
    expect(session.logs().join("\n")).toMatch(/observe \(after_subagent_created.*threw an error\. Spindle went on\./s)
  })
})
it.effect(
  "rule 20 deferred relationship options and message attachments name their milestone and leave no rows",
  () => {
    const deferred = [
      { agent: "notes", as: "block", blocking: true },
      { agent: "notes", as: "transfer", scopedEnv: ["X"] },
      { agent: "notes", as: "files", initAttachmentsProperty: "paths" },
      { agent: "immediate" },
    ]
    const base = treeSetup().setup
    const setup = treeSetup(
      {},
      {
        side: { subagents: [...relationships, ...deferred] },
        agents: [
          ...(base.agents ?? []),
          defineAgent({
            name: "immediate",
            sideA: { prompt: "notes", subagents: [{ agent: "notes", immediate: true }] },
            sideB: { human: true },
          }),
        ],
      },
    )
    return Effect.gen(function* () {
      const { id } = yield* parent()
      for (const [agent, pr] of [
        ["block", "M3b-3"],
        ["transfer", "M3b-4"],
        ["files", "M3b-4"],
        ["immediate", "M3b-4"],
      ] as const) {
        expect(yield* invoke(id, "subagent_create", { agent, name: "new" })).toMatchObject({
          status: "error",
          error: expect.stringContaining(pr),
        })
      }
      expect(yield* Effect.flip(createThread("immediate"))).toMatchObject({ message: expect.stringContaining("M3b-4") })
      const db = yield* SqlClient
      expect(yield* db`SELECT id FROM threads`).toEqual([{ id }])
      expect(yield* db`SELECT reference FROM subagents`).toEqual([])
      expect(yield* db`SELECT seq FROM queue`).toEqual([])
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const before = (yield* storedMessages(ref)).messages
      expect(
        yield* invoke(id, "subagent_message", {
          agent: "asker",
          reference: ref,
          content: "file",
          attachments: ["/input"],
        }),
      ).toMatchObject({ status: "error", error: expect.stringContaining("M3b-4") })
      expect((yield* storedMessages(ref)).messages).toEqual(before)
      const sql = yield* SqlClient
      expect(yield* sql`SELECT seq FROM queue`).toEqual([])
    }).pipe(Effect.provide(setup.layer))
  },
)
it.effect(
  "rule 24 a hook may name only a direct child and its eight projected fields always come from the registry",
  () => {
    let reference: string | null = null
    const hook = defineHook({
      id: "attribute",
      hook: "before_create_message",
      execute: async (_s, m) =>
        m.content === "tag"
          ? {
              ...m,
              subagent_id: reference,
              subagent_status: "forged",
              subagent_title: "forged",
              subagent_relationship: "forged",
              subagent_name: "forged",
              subagent_description: "forged",
              subagent_blocking: true,
              subagent_thread_name: "forged",
              subagent_spawn_group_id: "forged",
            }
          : m,
    })
    const { layer } = treeSetup({}, { agent: { hooks: ["attribute"] }, hooks: [hook] })
    return Effect.gen(function* () {
      const { id } = yield* parent()
      const ref = yield* createChild(id, "work_notes", "journal")
      yield* settled(ref)
      const other = yield* parent()
      const foreign = yield* createChild(other.id, "asker")
      const state = yield* stateAtRest(id)
      const inject = () => state.injectMessage({ role: "assistant", content: "tag" })
      for (const invalid of ["free text", foreign]) {
        reference = invalid
        yield* Effect.promise(() => expect(inject()).rejects.toMatchObject({ _tag: "HookFailed" }))
      }
      reference = ref
      const added = yield* Effect.promise(inject)
      const sql = yield* SqlClient
      expect(yield* sql`SELECT subagent_id FROM messages WHERE content='tag'`).toEqual([{ subagent_id: ref }])
      const expected = {
        subagent_id: ref,
        subagent_relationship: "work_notes",
        subagent_name: "notes",
        subagent_title: "notes title",
        subagent_description: "Work notebook",
        subagent_status: "awaiting_human",
        subagent_blocking: false,
        subagent_thread_name: "journal",
        subagent_spawn_group_id: null,
      }
      expect(yield* Effect.promise(() => state.getMessage(added.id))).toMatchObject(expected)
      yield* RunStore.use((s) => s.terminate(ref, external))
      expect((yield* storedMessages(id)).messages.find((m) => m.id === added.id)).toMatchObject({
        ...expected,
        subagent_status: "terminated",
      })
    }).pipe(Effect.provide(layer))
  },
)
it.effect(
  "rules 11, 12 and 17 nested invokeTool and queueTool use the code view and persist the queued caller and result",
  () => {
    let secretRefusal = ""
    const nest = defineTool({
      description: "create hidden and enqueue a list",
      execute: async (s: ThreadState) => {
        await s.setEnv("PRIVATE", "fixture-private-string", { type: "secret" })
        secretRefusal = await attempt(() =>
          s.queueTool("subagent_create", { agent: "watcher", name: "fixture-private-string" }),
        )
        const created = await s.invokeTool("subagent_create", createCall("watcher").arguments)
        await s.queueTool("subagents", {})
        return created
      },
    })
    const setup = treeSetup(
      { byModel: { lead: { responses: [{ toolCalls: [call("nest")] }, { text: "done" }] } } },
      { tools: { nest } },
    )
    return Effect.gen(function* () {
      const { id } = yield* parent()
      yield* sendMessage(id, "go")
      const messages = (yield* storedMessages(id)).messages
      const nested = messages.find((m) => m.role === "tool" && m.name === "nest")
      expect(secretRefusal).toBe("SecretInArguments")
      expect(nested?.tool_status).toBe("success")
      expect.assert(nested?.content)
      const ref = JSON.parse(nested.content).reference
      const listed = messages.find((m) => m.name === "subagents" && m.role === "tool")
      expect.assert(listed?.content)
      expect(JSON.parse(listed.content)).toMatchObject([{ relationship: "watcher", reference: ref }])
      expect(
        messages.some((m) =>
          JSON.parse(m.tool_calls ?? "[]").some((c: { id: string }) => c.id === listed.tool_call_id),
        ),
      ).toBe(true)
    }).pipe(Effect.provide(setup.layer))
  },
)
it.effect("rule 11 a handler on relay side B creates a child through invokeTool", () => {
  const setup = treeSetup().setup
  const handler = defineHandler({
    description: "delegate",
    execute: async (s) => {
      await s.setValue("created", await s.invokeTool("subagent_create", createCall().arguments))
    },
  })
  const layer = makeLayer({
    ...setup,
    agents: [
      ...(setup.agents ?? []),
      defineAgent({
        name: "relay",
        sideA: { human: true },
        sideB: { handler: "relay_child", subagents: relationships },
      }),
    ],
    handlers: { relay_child: handler },
  })
  return Effect.gen(function* () {
    const relay = yield* createThread("relay")
    yield* sendMessage(relay.id, "route")
    const rest = yield* stateAtRest(relay.id)
    expect(yield* Effect.promise(() => rest.getValue("created"))).toMatchObject({ status: "success" })
    expect(rest.children).toMatchObject([{ relationship: "researcher" }])
  }).pipe(Effect.provide(layer))
})
it.effect(
  "rule 17 and secrets section 2.1 a create writes the child only values redacted with the parent's secrets",
  () => {
    const secret = "fixture-parent-secret"
    const base = treeSetup()
    const layer = makeLayer({
      ...base.setup,
      prompts: [
        ...(base.setup.prompts ?? []).filter((p) => p.name !== "researcher"),
        definePrompt({
          name: "researcher",
          toolDescription: "researcher",
          model: "researcher",
          prompt: [
            { type: "text", content: "A=" },
            { type: "env", property: "topic" },
          ],
          requiredSchema: z.looseObject({ topic: z.string(), label: z.string().optional() }),
        }),
      ],
    })
    return Effect.gen(function* () {
      const { id } = yield* parent()
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() => state.setEnv("PRIVATE", secret, { type: "secret" }))
      const ref = yield* createChild(id, "researcher", "r1", {
        topic: `about ${secret}`,
        label: secret,
        note: [secret],
      })
      yield* settled(ref)
      const sql = yield* SqlClient
      const [stored] = yield* sql<{
        arguments: string
        creation_arguments: string
      }>`SELECT arguments, creation_arguments FROM threads WHERE id=${ref}`
      const expected = { topic: "about [redacted]", label: "[redacted]", note: ["[redacted]"] }
      expect(JSON.parse(stored?.arguments ?? "null")).toEqual(expected)
      expect(JSON.parse(stored?.creation_arguments ?? "null")).toEqual(expected)
      expect((yield* registry(id))[0]?.initialArguments).toEqual(expected)
      const request = base.providers.researcher.requests[0]
      expect(JSON.stringify(request)).not.toContain(secret)
      expect(request?.messages.find((m) => m.role === "system")?.content).toContain("A=about [redacted]")
    }).pipe(Effect.provide(layer))
  },
)
it.effect(
  "rules 12 and 13 the request's lifecycle descriptions carry the child's argument schema and send the model to subagents first",
  () => {
    const { layer, providers } = treeSetup()
    return Effect.gen(function* () {
      const { id } = yield* parent()
      yield* sendMessage(id, "go")
      const tools = providers.lead.requests[0]?.tools ?? []
      const describe = (name: string) => tools.find((t) => t.function.name === name)?.function.description ?? ""
      expect(describe("subagents")).toContain("Call it before subagent_create")
      expect(describe("subagent_create")).toContain("Call subagents first")
      const line = describe("subagent_create")
        .split("\n")
        .find((l) => l.startsWith("- researcher:"))
      const schema = JSON.parse(line?.split(" Arguments: ")[1] ?? "null")
      expect(schema).toMatchObject({
        type: "object",
        properties: { topic: { type: "string" }, label: { type: "string" } },
        required: ["topic"],
      })
    }).pipe(Effect.provide(layer))
  },
)
it.effect("rule 9 a required tool choice counts the lifecycle tools its request offers", () => {
  const { layer, providers } = treeSetup(
    { byModel: { lead: { responses: [{ toolCalls: [call("subagents")] }] } } },
    { prompt: { toolChoice: "required" }, side: { subagents: relationships, maxSteps: 1 } },
  )
  return Effect.gen(function* () {
    const { id } = yield* parent()
    const delivery = yield* sendMessage(id, "go")
    expect(delivery.outcome?.status).not.toBe("failed")
    const [request] = providers.lead.requests
    expect(request?.toolChoice).toBe("required")
    expect(request?.tools?.map((t) => t.function.name)).toEqual(lifecycle)
  }).pipe(Effect.provide(layer))
})
it.effect("rule 9 a required tool choice whose request offers no tool fails the run", () => {
  const { layer, providers } = treeSetup(
    {},
    { prompt: { toolChoice: "required" }, side: { subagents: [{ agent: "watcher", hidden: true }] } },
  )
  return Effect.gen(function* () {
    const { id } = yield* parent()
    const delivery = yield* sendMessage(id, "go")
    expect(delivery.outcome).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("toolChoice") },
    })
    expect(providers.lead.requests).toEqual([])
  }).pipe(Effect.provide(layer))
})
// A request hook that disables the only optional relationship before the request leaves.
const disableHelper = defineHook({
  id: "disable_helper",
  hook: "after_system_message",
  execute: async (s, system) => {
    await s.setEnv("HELPER_ON", "no", { type: "text" })
    return system
  },
})
const helperOnly = (prompt: { toolChoice?: "required" } = {}) =>
  treeSetup(
    {},
    {
      prompt,
      side: { subagents: [{ agent: "helper", optional: "HELPER_ON" }] },
      hooks: [disableHelper],
      agent: { hooks: ["disable_helper"] },
    },
  )
const helperOn = (id: string) =>
  Effect.flatMap(stateAtRest(id), (s) => Effect.promise(() => s.setEnv("HELPER_ON", "yes", { type: "text" })))
it.effect("rule 9 a request offers the lifecycle tools its relationships allow after its own hooks ran", () => {
  const { layer, providers } = helperOnly()
  return Effect.gen(function* () {
    const { id } = yield* parent()
    yield* helperOn(id)
    yield* sendMessage(id, "go")
    const [request] = providers.lead.requests
    expect.assert(request, "expected one request")
    expect(request.tools?.map((t) => t.function.name) ?? []).toEqual([])
  }).pipe(Effect.provide(layer))
})
it.effect("rule 9 a required tool choice reads the lifecycle tools its request offers after its own hooks ran", () => {
  const { layer, providers } = helperOnly({ toolChoice: "required" })
  return Effect.gen(function* () {
    const { id } = yield* parent()
    yield* helperOn(id)
    const delivery = yield* sendMessage(id, "go")
    expect(delivery.outcome).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("toolChoice") },
    })
    expect(providers.lead.requests).toEqual([])
  }).pipe(Effect.provide(layer))
})
it.effect(
  "decision 7 a child whose prompt requires a tool and whose side declares nothing fails setup and keeps its entry",
  () => {
    const base = treeSetup()
    const layer = makeLayer({
      ...base.setup,
      prompts: (base.setup.prompts ?? []).map((p) =>
        p.name === "asker" ? definePrompt({ ...p, toolChoice: "required" }) : p,
      ),
    })
    return Effect.gen(function* () {
      const { id } = yield* parent()
      const ref = yield* createChild(id, "asker")
      yield* settled(ref)
      const sql = yield* SqlClient
      expect(yield* sql`SELECT run_state, run_reason, start_failed_at FROM threads WHERE id=${ref}`).toEqual([
        { run_state: "failed", run_reason: "fatal_error", start_failed_at: expect.any(Number) },
      ])
      expect(yield* sql`SELECT disposition FROM queue WHERE thread_id=${ref}`).toEqual([{ disposition: "pending" }])
      expect(yield* sql`SELECT content FROM messages WHERE thread_id=${ref} AND role='user'`).toEqual([])
    }).pipe(Effect.provide(layer))
  },
)
it("rule 19 a create whose after_subagent_created stops the parent's session still returns the committed child", async () => {
  const hook = defineHook({
    id: "stop_parent",
    hook: "after_subagent_created",
    execute: async (s) => {
      await s.stopSession()
    },
  })
  const { setup } = treeSetup({}, { hooks: [hook], agent: { hooks: ["stop_parent"] } })
  await using(spindleDriver, setup, async (session, id) => {
    const result = await (await session.state(id)).invokeTool("subagent_create", createCall().arguments)
    const children = (await session.state(id)).children.map((c) => c.reference)
    expect(children).toHaveLength(1)
    expect(result).toMatchObject({ status: "success" })
    expect(JSON.parse(result.result ?? "null")).toMatchObject({ reference: children[0] })
  })
})
