import { expect, it } from "@effect/vitest"
import {
  defineHandler,
  defineHook,
  defineTool,
  type HookExecutionSource,
  type ThreadHookName,
  type ThreadState,
} from "@standardagents/spec"
import { Effect } from "effect"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { attempt, usingPeer } from "#conformance/scenarios/harness.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { child, need, page, positionHooks, setup, sourceName } from "#runtime/test/execution/parent-hook-fixtures.ts"
import { invoke, results } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool } from "#runtime/test/execution/upward-fixtures.ts"
import { spindleDriver } from "#runtime/test/spindle-driver.ts"
import { storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const idle = defineHandler({ execute: async () => {} })
const packedGate = (hooks: ReturnType<typeof need>[]) => child("gate", hooks, { sideA: { handler: "idle" } })
const root = () => createThread("assistant")
const gateRef = { agent: "gate" }
const before = (id: string) => need(id, "before_parent")
const hookSource = (relationshipName: string, agentName = relationshipName) => ({
  kind: "child",
  relationshipName,
  agentName,
})
const traceMessages = (calls: string[]) =>
  defineHook({
    id: "trace",
    hook: "before_create_message",
    execute: async (_s, m, c) => {
      calls.push(`${m.content}:${sourceName(c.source)}`)
      return m
    },
  })

for (const sources of ["both sides", "handoffs"] as const)
  it.effect(`orders ${sources} around the prompt in declaration and stage order`, () => {
    const seen: string[] = []
    const transform = (id: string) =>
      defineHook({
        id,
        hook: "after_system_message",
        execute: (_s, text, { source }) => {
          const mark = `${sourceName(source)}/${id}`
          seen.push(mark)
          return `${text} ${mark}`
        },
      })
    const requirements = [need("last"), before("first"), need("explicit", "after_parent"), before("second")]
    const handoffs = sources === "handoffs" ? ["route_z", "route_a"] : []
    const names = ["a2", "a1", ...(sources === "both sides" ? ["b"] : handoffs)]
    const provider = new ScriptedProvider([{ text: "done" }])
    const layer = setup({
      provider,
      hooks: ["first", "second", "base", "explicit", "last"].map(transform),
      side: { prompt: "assistant", stopOnResponse: true, subagents: [{ agent: "a2" }, { agent: "a1" }] },
      agent: sources === "both sides" ? { sideB: { prompt: "worker", subagents: [{ agent: "b", hidden: true }] } } : {},
      agents: names.map((n) => child(n, requirements)),
      prompt: { hooks: ["base"], tools: handoffs },
    })
    return Effect.gen(function* () {
      const { id } = yield* root()
      yield* sendMessage(id, "go")
      const expected = [
        ...names.flatMap((n) => [`${n}/first`, `${n}/second`]),
        "prompt/base",
        ...names.flatMap((n) => [`${n}/last`, `${n}/explicit`]),
      ]
      expect(seen).toEqual(expected)
      expect(
        provider.requests[0]?.messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join(" "),
      ).toContain(expected.join(" "))
    }).pipe(Effect.provide(layer))
  })

it.effect("gives each alias, default relationship, base and handoff its own full provenance", () => {
  const seen: HookExecutionSource[] = []
  const hook = defineHook({
    id: "marker",
    hook: "after_system_message",
    execute: (_s, text, { source }) => {
      seen.push(structuredClone(source))
      if (source.kind === "child") {
        source.relationshipName = "changed"
        if (source.package) source.package.packageId = "changed"
      }
      return text
    },
  })
  const packed = packedGate([before("marker")])
  const shared = child("plain", [before("marker")])
  const route = child("route", [need("marker")], { sideA: { handler: "idle" } })
  const layer = setup({
    hooks: [hook],
    packages: [
      { packageId: "pack", entryAgents: ["gate", "route"], handlers: { idle }, agents: [packed, route], hooks: [hook] },
    ],
    side: {
      stopOnResponse: true,
      subagents: [{ agent: "pack/gate", as: "first" }, { agent: "pack/gate", as: "second" }, { agent: "plain" }],
    },
    agents: [shared],
    prompt: { hooks: ["marker", "marker"], tools: ["pack/route"] },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    yield* sendMessage(id, "go")
    const pkg = { packageId: "pack", version: "1.0.0", source: "local", packedAt: 0 }
    expect(seen).toStrictEqual([
      { ...hookSource("first", "gate"), package: pkg },
      { ...hookSource("second", "gate"), package: pkg },
      hookSource("plain"),
      { kind: "prompt", promptName: "assistant" },
      { ...hookSource("route"), package: pkg },
    ])
  }).pipe(Effect.provide(layer))
})

it.effect("activates an enabled unspawned child and leaves an unreferenced installed package inert", () => {
  const seen: string[] = []
  const marker = defineHook({
    id: "mark",
    hook: "after_thread_created",
    execute: async (_s, c) => {
      seen.push(sourceName(c.source))
    },
  })
  const pack = (name: string) => ({
    packageId: name,
    entryAgents: ["gate"],
    handlers: { idle },
    agents: [packedGate([need("mark")])],
    hooks: [marker],
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    expect((yield* stateAtRest(id)).children).toEqual([])
    expect(seen).toEqual(["enabled"])
  }).pipe(
    Effect.provide(
      setup({
        packages: [pack("enabled_pack"), pack("unused_pack")],
        side: { subagents: [{ agent: "enabled_pack/gate", as: "enabled" }] },
      }),
    ),
  )
})

it.effect(
  "keeps the last accepted runtime write, vetoes an injected write and continues past a failed observer",
  () => {
    const events: string[] = []
    const transform = (id: string) =>
      defineHook({
        id,
        hook: "before_create_message",
        execute: async (_s, m) => {
          if (!m.content?.startsWith("reply") && !m.content?.startsWith("veto")) return m
          events.push(`${id}:${m.content}`)
          if (id === "broken") throw Error("refused")
          return { ...m, content: `${m.content} ${id}` }
        },
      })
    const observer = (id: string) =>
      defineHook({
        id,
        hook: "after_create_message",
        execute: async (_s, m) => {
          if (!m.content?.startsWith("reply")) return
          events.push(id)
          if (id === "throws") throw Error("observer failed")
        },
      })
    let veto: string | undefined
    const layer = setup({
      provider: new ScriptedProvider([calls("try_write"), { text: "reply" }]),
      tools: {
        try_write: fnTool(async (s) => {
          veto = await attempt(() => s.injectMessage({ role: "assistant", content: "veto" }))
        }),
      },
      hooks: [...["child", "base", "broken"].map(transform), observer("throws"), observer("survivor")],
      agent: { hooks: ["base"] },
      side: { stopOnResponse: true, subagents: [gateRef] },
      agents: [child("gate", [before("child"), need("broken"), need("throws"), need("survivor")])],
    })
    return Effect.gen(function* () {
      const { id } = yield* root()
      yield* sendMessage(id, "go")
      const contents = (yield* storedMessages(id)).messages.map((m) => m.content)
      expect(contents).toContain("reply child base")
      expect(contents.some((c) => c?.startsWith("veto"))).toBe(false)
      expect(veto).toBe("HookFailed")
      expect(events).toEqual([
        "child:veto",
        "base:veto child",
        "broken:veto child base",
        "child:reply",
        "base:reply child",
        "broken:reply child base",
        "throws",
        "survivor",
      ])
    }).pipe(Effect.provide(layer))
  },
)

for (const side of ["a", "b"] as const) {
  it.effect(`composes prompt assembly, streaming, stored tool results and message edits on side ${side}`, () => {
    const trace: { position: ThreadHookName; source: string; detail: string | null | undefined }[] = []
    const hooks = positionHooks((position, s, detail) => trace.push({ position, source: sourceName(s), detail }))
    const ids = hooks.map((h) => h.id)
    const provider = new ScriptedProvider([calls("edit"), calls("fail"), { text: "reply" }])
    const layer = setup({
      provider,
      humanOn: side === "a" ? "b" : "a",
      side: { subagents: [gateRef], stopOnResponse: true },
      agent: { hooks: ["before", "after"] },
      prompt: { hooks: ids.filter((id) => id !== "start") },
      agents: [child("gate", ids.map(before))],
      hooks,
      tools: {
        edit: fnTool(async (s) => {
          const m = await s.injectMessage({ role: "assistant", content: "draft" })
          await s.updateMessage(m.id, { content: "edited" })
        }),
        fail: defineTool({
          description: "Fail",
          execute: async () => ({ status: "error" as const, error: "test refusal" }),
        }),
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* root()
      yield* sendMessage(id, "go")
      const marks = (position: ThreadHookName, detail?: string) =>
        trace.filter((e) => e.position === position && (!detail || e.detail === detail)).map((e) => e.source)
      expect((yield* results(id)).map((m) => m.tool_status)).toEqual(["success", "error"])
      expect((yield* storedMessages(id)).messages.map((m) => m.content)).toContain("edited")
      for (const pos of ["after_system_message", "filter_messages", "prefilter_llm_history"] as const)
        expect(marks(pos), pos).toEqual(Array.from({ length: 3 }, () => ["gate", "prompt"]).flat())
      for (const pos of ["before_create_message", "after_create_message"] as const) {
        expect(marks(pos, "go"), pos).toEqual(["gate", "agent"])
        expect(marks(pos, "reply"), pos).toEqual(["gate", "prompt"])
      }
      expect(marks("before_update_message")).toEqual(["gate", "prompt"])
      expect(marks("after_update_message", "edited")).toEqual(["gate", "prompt"])
      for (const [name, result] of [
        ["edit", "after_tool_call_success"],
        ["fail", "after_tool_call_failure"],
      ] as const) {
        expect(marks("tool_call_started", name)).toEqual(["gate"])
        for (const pos of [result, "before_store_tool_result", "tool_call_done"] as const)
          expect(marks(pos, name), pos).toEqual(["gate", "prompt"])
      }
    }).pipe(Effect.provide(layer))
  })
}

it.effect("uses both sides' requirements and the agent base for handler delivery and handler writes", () => {
  const trace: string[] = []
  const hook = traceMessages(trace)
  const layer = setup({
    hooks: [hook],
    agent: {
      hooks: [hook.id],
      sideA: { handler: "answer", subagents: [{ agent: "left" }] },
      sideB: { prompt: "worker", subagents: [{ agent: "right" }] },
    },
    handlers: {
      answer: defineHandler({
        execute: async (s) => {
          await s.injectMessage({ role: "assistant", content: "handler write" })
          await s.stopSession()
        },
      }),
    },
    agents: [child("left", [before(hook.id)]), child("right", [need(hook.id)])],
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    yield* sendMessage(id, "delivery")
    expect(trace).toEqual([
      "delivery:left",
      "delivery:agent",
      "delivery:right",
      "handler write:left",
      "handler write:agent",
      "handler write:right",
    ])
  }).pipe(Effect.provide(layer))
})

it.effect("uses only the agent base for an at-rest injection and a direct tool's message", () => {
  const trace: string[] = []
  const hook = traceMessages(trace)
  const layer = setup({
    hooks: [hook],
    side: { subagents: [gateRef] },
    agent: { hooks: [hook.id] },
    agents: [child("gate", [before(hook.id)])],
    tools: {
      write: fnTool(async (s) => {
        await s.injectMessage({ role: "assistant", content: "direct" })
      }),
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    trace.length = 0
    const s = yield* stateAtRest(id)
    yield* Effect.promise(() => s.injectMessage({ role: "user", content: "rest" }))
    expect((yield* invoke(id, "write")).status).toBe("success")
    expect(trace).toEqual(["rest:agent", "direct:agent"])
  }).pipe(Effect.provide(layer))
})

it.effect("reads each side's flag defaults and observes setEnv at the next position in the same step", () => {
  const seen: string[] = []
  const mark = (p: string, s: HookExecutionSource) => seen.push(`${p}:${sourceName(s)}`)
  const system = defineHook({
    id: "system",
    hook: "after_system_message",
    execute: async (s, text, c) => {
      mark("system", c.source)
      if (c.source.kind === "prompt") await s.setEnv("ON", "yes", { type: "text" })
      return text
    },
  })
  const filter = defineHook({
    id: "filter",
    hook: "filter_messages",
    execute: async (s, m, c) => {
      mark("filter", c.source)
      if (c.source.kind === "prompt") await s.setEnv("ON", "no", { type: "text" })
      return m
    },
  })
  const history = defineHook({
    id: "history",
    hook: "prefilter_llm_history",
    execute: async (_s, m, c) => {
      mark("history", c.source)
      return m
    },
  })
  const tail = { ...filter, id: "tail" }
  const reqs = [...[system, filter, history].map((h) => before(h.id)), need("tail")]
  const layer = setup({
    hooks: [system, filter, history, tail],
    agents: [child("left", reqs), child("right", reqs)],
    prompt: { env: { ON: "no" }, hooks: ["system", "filter", "history"] },
    prompts: [page("worker", { env: { ON: "yes" } })],
    side: { stopOnResponse: true, subagents: [{ agent: "left", optional: "ON" }] },
    agent: { sideB: { prompt: "worker", subagents: [{ agent: "right", optional: "ON", hidden: true }] } },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    yield* sendMessage(id, "go")
    expect(seen).toEqual([
      "system:right",
      "system:prompt",
      "filter:left",
      "filter:right",
      "filter:prompt",
      "filter:left",
      "filter:right",
      "history:prompt",
    ])
  }).pipe(Effect.provide(layer))
})

it("sees another connection enable an observer when the child supplies the only streaming hooks", async () => {
  const events: string[] = []
  let remote: ThreadState
  const enable = defineHook({
    id: "enable",
    hook: "after_system_message",
    execute: async (_s, text) => {
      await remote.setEnv("ON", "yes", { type: "text" })
      return text
    },
  })
  const start = defineHook({
    id: "start",
    hook: "tool_call_started",
    execute: async (_s, call) => {
      events.push(`start ${call.function.name}`)
    },
  })
  const done = defineHook({
    id: "done",
    hook: "tool_call_done",
    execute: async (_s, call) => {
      events.push(`done ${call.function.name}`)
    },
  })
  await usingPeer(
    spindleDriver,
    {
      provider: new ScriptedProvider([calls("ping"), { text: "done" }]),
      prompt: { hooks: ["enable"] },
      tools: {
        ping: fnTool(async () => {
          events.push("body")
        }),
      },
      hooks: [enable, start, done],
      agents: [child("gate", [need("start"), need("done")])],
      side: { stopOnResponse: true, subagents: [{ agent: "gate", optional: "ON" }] },
      prompts: [page("worker")],
    },
    async (session, id, peer) => {
      remote = await peer.state(id)
      await session.send(id, "go")
      expect(await (await session.state(id)).env("ON")).toBe("yes")
      expect(events).toEqual(["start ping", "body", "done ping"])
    },
  )
})
