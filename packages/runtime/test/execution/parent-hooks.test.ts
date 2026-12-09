import { expect, it, test } from "@effect/vitest"
import { defineHandler, defineHook, defineModel, defineTool } from "@standardagents/spec"
import type { HookExecutionSource, SubagentRelationship, ThreadHookName, ThreadState } from "@standardagents/spec"
import { Duration, Effect, Fiber, Layer, Result } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { TestClock } from "effect/testing"
import { attempt, gate, stubTool, usingPeer } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { fixture } from "#runtime/test/cli/chat-process.ts"
import { child, need, page, positionHooks, setup, sourceName } from "#runtime/test/execution/parent-hook-fixtures.ts"
import { createCall, invoke, results, row, settled } from "#runtime/test/execution/tree-fixtures.ts"
import { calls, fnTool } from "#runtime/test/execution/upward-fixtures.ts"
import { makeLayer, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { inMemory, storeAt, storedMessages, withDatabaseFile } from "#runtime/test/store/contract-fixtures.ts"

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

for (const sources of ["both sides", "handoffs"] as const) {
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
      // Side B is a prompt and takes the next turn, which composes again. The first assembly is side A's.
      expect(seen.slice(0, expected.length)).toStrictEqual(expected)
      expect(
        provider.requests[0]?.messages
          .filter((m) => m.role === "system")
          .map((m) => m.content)
          .join(" "),
      ).toContain(expected.join(" "))
    }).pipe(Effect.provide(layer))
  })
}

it.effect("gives each alias, default relationship, base and handoff its own full provenance", () => {
  const seen: HookExecutionSource[] = []
  const hook = defineHook({
    id: "marker",
    hook: "after_system_message",
    execute: (_s, text, { source }) => {
      seen.push(structuredClone(source))
      if (source.kind === "child") {
        source.relationshipName = "changed"
        if (source.package) {
          source.package.packageId = "changed"
        }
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
    expect((yield* stateAtRest(id)).children).toStrictEqual([])
    expect(seen).toStrictEqual(["enabled"])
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
          if (!m.content?.startsWith("reply") && !m.content?.startsWith("veto")) {
            return m
          }
          events.push(`${id}:${m.content}`)
          if (id === "broken") {
            throw new Error("refused")
          }
          return { ...m, content: `${m.content} ${id}` }
        },
      })
    const observer = (id: string) =>
      defineHook({
        id,
        hook: "after_create_message",
        execute: async (_s, m) => {
          if (!m.content?.startsWith("reply")) {
            return
          }
          events.push(id)
          if (id === "throws") {
            throw new Error("observer failed")
          }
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
      expect(events).toStrictEqual([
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
      expect((yield* results(id)).map((m) => m.tool_status)).toStrictEqual(["success", "error"])
      expect((yield* storedMessages(id)).messages.map((m) => m.content)).toContain("edited")
      for (const pos of ["after_system_message", "filter_messages", "prefilter_llm_history"] as const) {
        expect(marks(pos), pos).toStrictEqual(Array.from({ length: 3 }, () => ["gate", "prompt"]).flat())
      }
      for (const pos of ["before_create_message", "after_create_message"] as const) {
        expect(marks(pos, "go"), pos).toStrictEqual(["gate", "agent"])
        expect(marks(pos, "reply"), pos).toStrictEqual(["gate", "prompt"])
      }
      expect(marks("before_update_message")).toStrictEqual(["gate", "prompt"])
      expect(marks("after_update_message", "edited")).toStrictEqual(["gate", "prompt"])
      for (const [name, result] of [
        ["edit", "after_tool_call_success"],
        ["fail", "after_tool_call_failure"],
      ] as const) {
        expect(marks("tool_call_started", name)).toStrictEqual(["gate"])
        for (const pos of [result, "before_store_tool_result", "tool_call_done"] as const) {
          expect(marks(pos, name), pos).toStrictEqual(["gate", "prompt"])
        }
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
    expect(trace).toStrictEqual([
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
    expect(trace).toStrictEqual(["rest:agent", "direct:agent"])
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
      if (c.source.kind === "prompt") {
        await s.setEnv("ON", "yes", { type: "text" })
      }
      return text
    },
  })
  const filter = defineHook({
    id: "filter",
    hook: "filter_messages",
    execute: async (s, m, c) => {
      mark("filter", c.source)
      if (c.source.kind === "prompt") {
        await s.setEnv("ON", "no", { type: "text" })
      }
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
    expect(seen).toStrictEqual([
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

test("sees another connection enable an observer when the child supplies the only streaming hooks", async () => {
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
      await expect((await session.state(id)).env("ON")).resolves.toBe("yes")
      expect(events).toStrictEqual(["start ping", "body", "done ping"])
    },
  )
})

for (const problem of ["missing", "user-scoped"] as const) {
  it.effect(`rejects a newly enabled ${problem} requirement before any hook at the next position`, () => {
    const seen: string[] = []
    const secret = "classified_requirement_9aa"
    const enable = defineHook({
      id: "enable",
      hook: "after_system_message",
      execute: async (s, text) => {
        seen.push("enable")
        await s.setEnv("CREDENTIAL", secret, { type: "secret" })
        await s.setEnv("ON", "yes", { type: "text" })
        return text
      },
    })
    const mark = defineHook({
      id: "mark",
      hook: "filter_messages",
      execute: async (_s, m, c) => {
        seen.push(sourceName(c.source))
        return m
      },
    })
    const user = defineHook({ id: secret, hook: "user_value_changed", execute: async () => {} })
    const provider = new ScriptedProvider([{ text: "should not run" }])
    const layer = setup({
      provider,
      hooks: [enable, mark, ...(problem === "missing" ? [] : [user])],
      agents: [child("gate", [before("mark"), need(secret)])],
      side: { stopOnResponse: true, subagents: [{ agent: "gate", as: "audit", optional: "ON" }] },
      prompt: { hooks: ["enable", "mark"] },
    })
    return Effect.gen(function* () {
      const { id } = yield* root()
      const { outcome } = yield* sendMessage(id, "go")
      expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
      expect(outcome?.error?.message).toContain("audit")
      expect(outcome?.error?.message).toContain("[redacted]")
      expect(outcome?.error?.message).not.toContain(secret)
      expect(seen).toStrictEqual(["enable"])
      expect(provider.requests).toStrictEqual([])
    }).pipe(Effect.provide(layer))
  })
}

it.effect(
  "runs a grandchild's birth hook only on its parent and announces immediate and manual children after commit",
  () => {
    const births: string[] = []
    const announcements: string[] = []
    const birth = defineHook({
      id: "birth",
      hook: "after_thread_created",
      execute: async (s, c) => {
        births.push(`${s.threadId}:${sourceName(c.source)}`)
      },
    })
    const announce = defineHook({
      id: "announce",
      hook: "after_subagent_created",
      execute: async (s, other, c) => {
        const committed = await s.getChildThread(other.threadId)
        announcements.push(`${s.threadId}:${committed?.threadId}:${sourceName(c.source)}`)
      },
    })
    const layer = setup({
      hooks: [birth, announce],
      agent: { hooks: ["birth", "announce"], sideB: { handler: "idle", subagents: [{ agent: "peer" }] } },
      provider: new ScriptedProvider([calls("subagent_create", { agent: "manual", name: "manual" }), { text: "done" }]),
      side: { stopOnResponse: true, subagents: [{ agent: "branch", immediate: true }, { agent: "manual" }] },
      handlers: { idle: defineHandler({ execute: async () => {} }) },
      agents: [
        child("branch", [before("birth"), before("announce")], {
          sideA: { handler: "idle", subagents: [{ agent: "leaf" }] },
        }),
        child("leaf", [need("birth")]),
        child("peer", [need("birth"), need("announce")]),
        child("manual", [], { sideA: { handler: "idle" } }),
      ],
    })
    return Effect.gen(function* () {
      const { id } = yield* root()
      yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
      const [branch] = (yield* stateAtRest(id)).children
      expect.assert(branch)
      yield* sendMessage(id, "go")
      const manual = (yield* stateAtRest(id)).children.find((c) => c.relationship === "manual")
      expect.assert(manual)
      expect(births.filter((b) => b.startsWith(id))).toStrictEqual([`${id}:branch`, `${id}:agent`, `${id}:peer`])
      expect(births.filter((b) => b.startsWith(branch.reference))).toStrictEqual([`${branch.reference}:leaf`])
      expect(announcements).toStrictEqual(
        [branch.reference, manual.reference].flatMap((c) => [
          `${id}:${c}:branch`,
          `${id}:${c}:agent`,
          `${id}:${c}:peer`,
        ]),
      )
    }).pipe(Effect.provide(layer))
  },
)

it.effect("binds a packed birth hook to its private helper, the parent's storage, secrets and hook lifetime", () => {
  const token = "registry-credential-84f1"
  let retained: ThreadState | undefined
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (s) => {
      retained = s
      const result = await s.invokeTool("helper", {})
      await s.setValue("helper", result.result)
      await s.injectMessage({ role: "assistant", content: `credential ${token}` })
    },
  })
  const layer = setup({
    packages: [
      {
        packageId: "pack",
        entryAgents: ["gate"],
        handlers: { idle },
        agents: [packedGate([need("birth")])],
        hooks: [birth],
        tools: { helper: stubTool("package helper", "package") },
      },
    ],
    tools: { helper: stubTool("host helper", "host") },
    side: { subagents: [{ agent: "pack/gate", as: "gate" }] },
    agents: [child("vault", [], { env: { KEY: token } })],
    prompts: [
      page("worker", { variables: [{ name: "KEY", type: "secret", required: false, description: "credential" }] }),
    ],
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    const parent = yield* stateAtRest(id)
    expect(yield* Effect.promise(() => parent.getValue("helper"))).toBe("package")
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toStrictEqual(["credential [redacted]"])
    const late = retained
    expect.assert(late)
    expect(yield* Effect.promise(() => attempt(() => late.setValue("late", true)))).toBe("HandleExpired")
    expect(yield* Effect.promise(() => parent.getValue("late"))).toBeNull()
  }).pipe(Effect.provide(layer))
})

it.effect("keeps a root and an announced child after observer throws but fails a child's throwing birth", () => {
  const calls: string[] = []
  const bad = defineHook({
    id: "bad_birth",
    hook: "after_thread_created",
    execute: async (s) => {
      calls.push(`birth ${s.threadId}`)
      throw new Error("birth callback failed")
    },
  })
  const announce = defineHook({
    id: "bad_announce",
    hook: "after_subagent_created",
    execute: async (_s, c) => {
      calls.push(`announce ${c.threadId}`)
      throw new Error("announcement failed")
    },
  })
  const layer = setup({
    hooks: [bad, announce],
    agents: [
      child("gate", [need("bad_birth"), need("bad_announce")], {
        sideA: { prompt: "worker", stopOnResponse: true, subagents: [{ agent: "leaf" }] },
      }),
      child("leaf", [need("bad_birth")]),
    ],
    side: { subagents: [gateRef], stopOnResponse: true },
    provider: new ScriptedProvider([
      { toolCalls: [createCall("gate")] },
      { text: "done" },
      { text: "done" },
      { text: "done" },
    ]),
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    yield* sendMessage(id, "go")
    const [c] = (yield* stateAtRest(id)).children
    expect.assert(c)
    yield* settled(c.reference)
    expect(calls).toContain(`birth ${id}`)
    expect(calls).toContain(`announce ${c.reference}`)
    expect(calls).toContain(`birth ${c.reference}`)
    expect((yield* results(id))[0]?.tool_status).toBe("success")
    expect(yield* row(c.reference)).toMatchObject({
      initialized_at: null,
      run_state: "failed",
      run_reason: "fatal_error",
    })
  }).pipe(Effect.provide(layer))
})

for (const kind of ["root", "manual child"] as const) {
  it.effect(
    `rolls back the entire ${kind} tree when a transferred flag enables a broken requirement below a sibling`,
    () => {
      const births: string[] = []
      const birth = defineHook({
        id: "birth",
        hook: "after_thread_created",
        execute: async (s) => {
          births.push(s.threadId)
        },
      })
      const siblings: SubagentRelationship[] = [
        { agent: "good", immediate: true },
        { agent: "branch", immediate: { scopedEnv: ["FLAG"] } },
      ]
      const branch = child("branch", [], {
        sideA: { handler: "finish", subagents: [{ agent: "invalid", optional: "FLAG" }] },
      })
      const owner = child("hub", [], { sideA: { handler: "finish", subagents: siblings }, hooks: ["birth"] })
      const manual = kind === "manual child"
      const agent = manual
        ? {
            sideA: {
              handler: "finish",
              subagents: [{ agent: "hub", blocking: true, scopedEnv: ["FLAG"], initAttachmentsProperty: "files" }],
            },
          }
        : { ...owner, name: "assistant", env: { FLAG: "yes" } }
      const layer = setup({
        agent,
        hooks: [birth],
        agents: [owner, branch, child("good", [], { hooks: ["birth"] }), child("invalid", [need("missing")])],
        handlers: { finish: defineHandler({ execute: async (s) => s.stopSession({ result: "done" }) }) },
      })
      return Effect.gen(function* () {
        let parent: string | undefined
        if (manual) {
          parent = (yield* root()).id
          const s = yield* stateAtRest(parent)
          yield* Effect.promise(() => s.setEnv("FLAG", "yes", { type: "text" }))
          yield* Effect.promise(() => s.writeFile("/source", "copy these bytes", "text/plain"))
        }
        const initial = yield* treeCounts
        const refusal =
          parent === undefined
            ? yield* Effect.map(Effect.result(root()), (r) => (Result.isFailure(r) ? r.failure.message : undefined))
            : (yield* invoke(parent, "subagent_create", {
                agent: "hub",
                name: "manual",
                arguments: { files: ["/source"] },
              })).error
        expect(yield* treeCounts).toStrictEqual(initial)
        expect(refusal).toContain("invalid")
        expect(refusal).toContain("missing")
        expect(births).toStrictEqual([])
      }).pipe(Effect.provide(layer))
    },
  )
}

for (const [name, alias, broken] of [
  ["lead", "gate", "offline"],
  ["dispatcher", "delegate", "unavailable"],
] as const) {
  it.effect(`fails an existing ${name} before delivery when ${broken} cannot load`, () =>
    withDatabaseFile((filename) =>
      Effect.gen(function* () {
        const { id } = yield* createThread(name).pipe(
          Effect.provide(
            name === "lead"
              ? fixtureInstallation(filename, "subagents")
              : makeLayer(
                  { provider: new ScriptedProvider([]), agents: [child(name)], prompts: [page("worker")] },
                  { filename },
                ),
          ),
        )
        yield* Effect.gen(function* () {
          const { outcome } = yield* sendMessage(id, "go")
          expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
          expect(outcome?.error?.message).toContain(alias)
          expect(outcome?.error?.message).toContain(broken)
          const s = yield* stateAtRest(id)
          expect(yield* Effect.promise(() => s.getValue("partially_installed"))).toBeNull()
          expect(yield* Effect.promise(() => s.getValue("handler_ran"))).toBeNull()
          expect((yield* storedMessages(id)).messages).toStrictEqual([])
        }).pipe(Effect.provide(fixtureInstallation(filename)))
      }),
    ),
  )
}

it.effect("releases a blocking caller once when its committed child fails before the first take", () =>
  withDatabaseFile((filename) =>
    Effect.gen(function* () {
      const project = {
        provider: new ScriptedProvider([
          { toolCalls: [createCall("watcher")] },
          { text: "received error" },
          { text: "done" },
        ]),
        side: { stopOnResponse: true, subagents: [{ agent: "watcher", blocking: true }] },
        agents: [
          child("watcher", [], { sideA: { prompt: "worker", subagents: [gateRef] } }),
          child("gate", [need("birth")]),
        ],
        prompts: [page("worker")],
        hooks: [defineHook({ id: "birth", hook: "after_thread_created", execute: async () => {} })],
      }
      // The first worker admits the real call and wait. A second worker owns the child's first claim.
      const stores = Layer.effect(
        RunStore,
        RunStore.use((store) => Effect.succeed({ ...store, claimStart: () => Effect.succeed(false) })),
      ).pipe(Layer.provideMerge(storeAt(filename)))
      yield* Effect.gen(function* () {
        const { id } = yield* root()
        const run = yield* Effect.forkScoped(sendMessage(id, "create"))
        const sql = yield* SqlClient
        const pending = () => sql<{ child: string; entry_seq: number }>`SELECT child,entry_seq FROM subagent_waits`
        while (!(yield* pending()).length && !run.pollUnsafe()) {
          yield* Effect.yieldNow
        }
        const [wait] = yield* pending()
        expect.assert(wait)
        yield* verifyFirstStart(wait.child, wait.entry_seq).pipe(Effect.provide(fixtureInstallation(filename)))
        yield* TestClock.adjust("250 millis")
        yield* Fiber.join(run)
        const [answer] = yield* results(id)
        expect(answer).toMatchObject({ tool_status: "error", content: expect.stringContaining("offline") })
        expect(yield* pending()).toStrictEqual([])
        const notices = (yield* storedMessages(id)).messages.filter((m) => m.subagent_id === wait.child)
        expect(notices.map((m) => m.content)).toStrictEqual([expect.stringContaining("failed to start")])
        const repaired = makeLayer(
          {
            provider: new ScriptedProvider([]),
            agents: [
              child("watcher", [], { sideA: { handler: "serve", subagents: [gateRef] } }),
              child("gate", [need("birth")]),
            ],
            hooks: project.hooks,
            prompts: project.prompts,
            handlers: { serve: idle },
          },
          { filename },
        )
        yield* sendMessage(wait.child, "new admission").pipe(Effect.provide(repaired))
        expect((yield* row(wait.child))?.initialized_at).toStrictEqual(expect.any(Number))
        expect((yield* storedMessages(wait.child)).messages.map((m) => m.content)).toContain("new admission")
      }).pipe(Effect.scoped, Effect.provide(makeLayer(project, { stores })))
    }),
  ),
)

for (const source of ["relationship", "entry handoff"] as const) {
  it.effect(`refuses a target with a broken ${source} before changing owner or arguments`, () => {
    const provider = new ScriptedProvider([calls("target", { value: "new" }), { text: "still here" }])
    const target = child("target", [], {
      sideA: {
        prompt: "worker",
        stopOnResponse: true,
        ...(source === "relationship" && { subagents: [{ agent: "broken", as: "delegate" }] }),
      },
    })
    const broken = child("broken", [need("missing")])
    const layer = setup({
      provider,
      agents: [target, broken],
      prompt: { tools: ["target"] },
      prompts: [page("worker", { tools: source === "entry handoff" ? ["broken"] : [] })],
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant", { arguments: { value: "original" } })
      yield* sendMessage(id, "go")
      const [tool] = yield* results(id)
      expect(tool).toMatchObject({ tool_status: "error", content: expect.stringContaining("missing") })
      expect(tool?.content).toContain(source === "relationship" ? "delegate" : "broken")
      const owner = yield* row(id)
      expect(owner?.agent_id).toBe("assistant")
      expect(JSON.parse(String(owner?.arguments))).toStrictEqual({ value: "original" })
    }).pipe(Effect.provide(layer))
  })
}

it.effect("drops the source composition before the handoff target's initialization write", () => {
  const trace: string[] = []
  const hook = traceMessages(trace)
  const target = child("target", [before(hook.id)], {
    sideA: { prompt: "worker", stopOnResponse: true, subagents: [{ agent: "new" }] },
  })
  const layer = setup({
    provider: new ScriptedProvider([calls("target", { note: "target init" }), { text: "target reply" }]),
    side: { stopOnResponse: true, subagents: [{ agent: "old" }] },
    agents: [child("old", [before(hook.id)]), target, child("new", [need(hook.id)])],
    prompt: { tools: [{ name: "target", initUserMessageProperty: "note" }] },
    hooks: [hook],
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    yield* sendMessage(id, "go")
    expect((yield* row(id))?.agent_id).toBe("target")
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toContain("target init")
    expect(trace.filter((x) => x.startsWith("target init:"))).toStrictEqual(["target init:new"])
    expect(trace.filter((x) => x.startsWith("target reply:"))).toStrictEqual(["target reply:new"])
  }).pipe(Effect.provide(layer))
})

it.effect("returns a nested composition failure to the outer prompt without running the nested prompt", () => {
  const outer = new ScriptedProvider([calls("nested"), { text: "outer recovered" }])
  const nested = new ScriptedProvider([{ text: "should not run" }])
  const layer = setup({
    provider: outer,
    prompt: { tools: ["nested"] },
    agents: [child("broken", [need("missing")])],
    prompts: [page("worker"), page("nested", { model: "nested", tools: ["broken"] })],
    models: [defineModel({ name: "nested", model: "nested", provider: nested.factory })],
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    const { outcome } = yield* sendMessage(id, "go")
    expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
    expect((yield* results(id))[0]).toMatchObject({
      tool_status: "error",
      content: expect.stringContaining("missing"),
    })
    expect(nested.requests).toStrictEqual([])
    expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("outer recovered")
  }).pipe(Effect.provide(layer))
})

it.effect("uses the active runAgent relationship while the persisted owner stays the same", () => {
  const trace: string[] = []
  const hook = traceMessages(trace)
  const layer = setup({
    agents: [
      child("alternate", [], { sideA: { prompt: "worker", stopOnResponse: true, subagents: [{ agent: "new" }] } }),
      child("old", [before(hook.id)]),
      child("new", [need(hook.id)]),
    ],
    hooks: [hook],
    side: { subagents: [{ agent: "old" }] },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    const s = yield* stateAtRest(id)
    yield* Effect.promise(() => s.runAgent("alternate"))
    yield* settled(id)
    expect((yield* row(id))?.agent_id).toBe("assistant")
    expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("done")
    expect(trace.filter((x) => x.startsWith("done:"))).toStrictEqual(["done:new"])
  }).pipe(Effect.provide(layer))
})

it.effect("fails the run when a handler catches the composition refusal of its own write", () => {
  const handled = gate()
  let caught: string | undefined
  const answer = defineHandler({
    execute: async (s) => {
      await s.setEnv("ON", "yes", { type: "text" })
      caught = await attempt(() => s.injectMessage({ role: "assistant", content: "blocked" }))
      handled.release()
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    const { outcome } = yield* sendMessage(id, "go")
    yield* Effect.promise(() => handled.opened)
    expect(caught).toBe("SetupError")
    expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
    expect(outcome?.error?.message).toContain("missing")
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toStrictEqual(["go"])
  }).pipe(
    Effect.provide(
      setup({
        handlers: { answer },
        agent: { sideA: { handler: "answer", subagents: [{ agent: "gate", optional: "ON" }] } },
        agents: [child("gate", [need("missing")])],
      }),
    ),
  )
})

it.effect("fails a child's start when its birth hook enables a broken relationship before the announcement", () => {
  const enable = defineHook({
    id: "enable",
    hook: "after_thread_created",
    execute: async (s) => {
      await s.setEnv("ON", "yes", { type: "text" })
    },
  })
  const branch = child("branch", [], {
    hooks: ["enable"],
    sideA: {
      handler: "idle",
      subagents: [
        { agent: "good", immediate: true },
        { agent: "gate", optional: "ON" },
      ],
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    yield* ThreadSupervisor.use((s) => s.awaitQuiet(id))
    const [created] = (yield* stateAtRest(id)).children
    expect.assert(created)
    expect(yield* row(created.reference)).toMatchObject({
      initialized_at: null,
      run_state: "failed",
      run_reason: "fatal_error",
    })
  }).pipe(
    Effect.provide(
      setup({
        hooks: [enable],
        agents: [branch, child("good"), child("gate", [need("missing")])],
        side: { subagents: [{ agent: "branch", immediate: true }] },
        handlers: { idle },
      }),
    ),
  )
})

it.effect("returns a nested streaming refusal as the nested prompt's error and lets the outer prompt recover", () => {
  let remote: ThreadState | undefined
  const flag = (value: string) => remote?.setEnv("ON", value, { type: "text" })
  const nested = new ScriptedProvider([
    async () => {
      await flag("yes")
      return calls("noop")
    },
  ])
  const finished = gate()
  let nestedError: string | undefined
  const wrapper = defineTool({
    description: "Run the nested prompt",
    uses: ["nested"],
    execute: async (s) => {
      try {
        const result = await s.invokeTool("nested", {})
        nestedError = result.error
        return result
      } finally {
        await flag("no")
        finished.release()
      }
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    remote = yield* stateAtRest(id)
    const { outcome } = yield* sendMessage(id, "go")
    yield* Effect.promise(() => finished.opened)
    expect(nested.requests).toHaveLength(1)
    expect(nestedError).toContain("missing")
    expect(outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
    expect((yield* storedMessages(id)).messages.at(-1)?.content).toBe("outer recovered")
  }).pipe(
    Effect.provide(
      setup({
        provider: new ScriptedProvider([calls("wrapper"), { text: "outer recovered" }]),
        agents: [child("gate", [need("missing")])],
        side: { stopOnResponse: true, subagents: [{ agent: "gate", optional: "ON" }] },
        prompt: { tools: ["wrapper", "nested"] },
        prompts: [page("worker"), page("nested", { model: "nested", tools: ["noop"] })],
        models: [defineModel({ name: "nested", model: "nested", provider: nested.factory })],
        tools: { wrapper, noop: fnTool(async () => {}) },
      }),
    ),
  )
})

it.effect("resumes timeout cleanup on the done hooks its position selected after a child disables itself", () => {
  const entered = gate()
  const release = gate()
  const events: string[] = []
  const childDone = defineHook({
    id: "child_done",
    hook: "tool_call_done",
    execute: async (s, call) => {
      if (call.id !== "inner") {
        return
      }
      events.push("child")
      await s.setEnv("ON", "no", { type: "text" })
      entered.release()
      await release.opened
    },
  })
  const baseDone = defineHook({
    id: "base_done",
    hook: "tool_call_done",
    execute: async (_s, call) => {
      if (call.id === "inner") {
        events.push("base")
      }
    },
  })
  const nested = new ScriptedProvider([{ toolCalls: [{ id: "inner", name: "ok", arguments: {} }] }, { text: "done" }])
  const project = {
    provider: new ScriptedProvider([calls("worker"), { text: "finished" }]),
    side: { stopOnResponse: true, subagents: [{ agent: "gate", optional: "ON" }] },
    agent: { env: { ON: "yes" } },
    agents: [child("gate", [before("child_done")])],
    prompt: { tools: ["worker"] },
    prompts: [page("worker", { model: "nested", tools: ["ok"], hooks: ["base_done"] })],
    models: [defineModel({ name: "nested", model: "nested", provider: nested.factory })],
    hooks: [childDone, baseDone],
    tools: { ok: fnTool(async () => {}) },
  }
  return Effect.gen(function* () {
    const { id } = yield* root()
    const sent = yield* Effect.forkChild(sendMessage(id, "go"))
    yield* Effect.promise(() => entered.opened)
    yield* TestClock.adjust("50 millis")
    const { outcome } = yield* Fiber.join(sent)
    expect(outcome?.reason).toBe("stop_on_response")
    expect(events).toStrictEqual(["child", "base"])
  }).pipe(
    Effect.ensuring(Effect.sync(release.release)),
    Effect.provide(
      makeLayer(project, { toolTimeout: (name) => (name === "worker" ? Duration.millis(50) : undefined) }),
    ),
  )
})

it.effect("reads the same history for a disabled filter requirement as for no filter", () => {
  const projected = (required: boolean) => {
    const sizes: number[] = []
    let filtered = 0
    const filter = defineHook({
      id: "filter",
      hook: "filter_messages",
      execute: async (_s, rows) => {
        filtered++
        return rows
      },
    })
    const stores = Layer.effect(
      MessageStore,
      MessageStore.use((store) =>
        Effect.succeed({
          ...store,
          project: (rows) => store.project(rows).pipe(Effect.tap(() => Effect.sync(() => sizes.push(rows.length)))),
        }),
      ),
    ).pipe(Layer.provideMerge(inMemory))
    const project = {
      provider: new ScriptedProvider([{ text: "done" }]),
      side: { stopOnResponse: true, subagents: [{ agent: "gate", optional: "ON" }] },
      prompts: [page("worker")],
      agents: [child("gate", required ? [need("filter")] : [])],
      hooks: [filter],
    }
    return Effect.gen(function* () {
      const { id } = yield* root()
      const s = yield* stateAtRest(id)
      for (let i = 0; i < 20; i++) {
        yield* Effect.promise(() => s.injectMessage({ role: "user", content: "past" }))
      }
      sizes.length = 0
      yield* sendMessage(id, "go")
      expect(filtered).toBe(0)
      return sizes
    }).pipe(Effect.provide(makeLayer(project, { stores })))
  }
  return Effect.gen(function* () {
    expect(yield* projected(true)).toStrictEqual(yield* projected(false))
  })
})

for (const kind of ["root", "manual child"] as const) {
  it.effect(`refuses a ${kind} whose own hook list names an undefined hook before any row commits`, () => {
    const hub = { hooks: ["absent_base"], sideA: { handler: "idle", subagents: [{ agent: "good", immediate: true }] } }
    const manual = kind === "manual child"
    return Effect.gen(function* () {
      const parent = manual ? (yield* root()).id : undefined
      const initial = yield* treeCounts
      const refusal =
        parent === undefined
          ? (yield* Effect.flip(root())).message
          : (yield* invoke(parent, "subagent_create", { agent: "hub", name: "manual" })).error
      expect(refusal).toContain("absent_base")
      expect(yield* treeCounts).toStrictEqual(initial)
    }).pipe(
      Effect.provide(
        setup({
          agent: manual ? { sideA: { handler: "idle", subagents: [{ agent: "hub" }] } } : hub,
          agents: [child("hub", [], hub), child("good")],
          handlers: { idle },
        }),
      ),
    )
  })
}

it.effect("refuses a lead whose relationship names an entry agent of a package that failed to import", () => {
  const registry = Registry.layer(fixture("subagents-parent-hooks-package-import")).pipe(Layer.provide(PlatformLive))
  return Effect.gen(function* () {
    const { issues } = yield* Registry
    expect(issues).toContainEqual(
      expect.objectContaining({
        code: "definition_load_failed",
        file: expect.stringContaining("standardagent-gate/index.js"),
      }),
    )
    const initial = yield* treeCounts
    const refusal = yield* Effect.flip(createThread("lead"))
    expect(refusal.message).toContain("standardagent-gate/gate")
    expect(yield* treeCounts).toStrictEqual(initial)
  }).pipe(Effect.provide(supervisorLayer().pipe(Layer.provideMerge(Layer.merge(registry, inMemory)))))
})

it.effect("prepares the parent's prompt declarations for a root's composed birth hooks", () => {
  const token = "birth_credential_4c2"
  const birth = defineHook({
    id: "birth",
    hook: "after_thread_created",
    execute: async (s) => {
      await s.setEnv("SECRET", token, { type: "text" })
      await s.injectMessage({ role: "assistant", content: await s.env("SECRET") })
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    expect((yield* storedMessages(id)).messages.map((m) => m.content)).toStrictEqual(["[redacted]"])
  }).pipe(
    Effect.provide(
      setup({
        hooks: [birth],
        prompt: { variables: [{ name: "SECRET", type: "secret", description: "Private token", required: false }] },
        side: { subagents: [gateRef] },
        agents: [child("gate", [need("birth")])],
      }),
    ),
  )
})

it.effect("redacts a value another handle classified mid-step from a composition refusal", () => {
  const token = "refusal_secret_7d1"
  let remote: ThreadState | undefined
  const enable = defineHook({
    id: "enable",
    hook: "after_system_message",
    execute: async (_s, text) => {
      await remote?.setEnv("CREDENTIAL", token, { type: "secret" })
      await remote?.setEnv("ON", "yes", { type: "text" })
      return text
    },
  })
  return Effect.gen(function* () {
    const { id } = yield* root()
    remote = yield* stateAtRest(id)
    const { outcome } = yield* sendMessage(id, "go")
    expect(outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
    expect(outcome?.error?.message).toContain("[redacted]")
    expect(outcome?.error?.message).not.toContain(token)
  }).pipe(
    Effect.provide(
      setup({
        hooks: [enable],
        prompt: { hooks: ["enable"] },
        side: { stopOnResponse: true, subagents: [{ agent: "gate", optional: "ON" }] },
        agents: [child("gate", [need(token)])],
      }),
    ),
  )
})

it.effect("runs a packed requirement from its own package when the host defines a hook with the same id", () => {
  const hits: string[] = []
  const birth = (origin: string) =>
    defineHook({
      id: "birth",
      hook: "after_thread_created",
      execute: async (_s, { source }) => {
        hits.push(`${origin}:${source.kind === "child" ? source.package?.packageId : source.kind}`)
      },
    })
  return Effect.gen(function* () {
    yield* root()
    expect(hits).toStrictEqual(["package:pack"])
  }).pipe(
    Effect.provide(
      setup({
        hooks: [birth("host")],
        side: { subagents: [{ agent: "pack/gate", as: "gate" }] },
        packages: [
          {
            packageId: "pack",
            entryAgents: ["gate"],
            handlers: { idle },
            agents: [packedGate([need("birth")])],
            hooks: [birth("package")],
          },
        ],
      }),
    ),
  )
})

it.effect("gives a second requirement on one relationship a source the first callback could not edit", () => {
  const seen: string[] = []
  const hooks = ["first", "second"].map((id) =>
    defineHook({
      id,
      hook: "after_thread_created",
      execute: async (_s, { source }) => {
        if (source.kind !== "child") {
          return
        }
        seen.push(`${id}:${source.relationshipName}:${source.package?.packageId}`)
        source.relationshipName = "edited"
        if (source.package) {
          source.package.packageId = "edited"
        }
      },
    }),
  )
  return Effect.gen(function* () {
    yield* root()
    expect(seen).toStrictEqual(["first:gate:pack", "second:gate:pack"])
  }).pipe(
    Effect.provide(
      setup({
        side: { subagents: [{ agent: "pack/gate", as: "gate" }] },
        packages: [
          {
            packageId: "pack",
            entryAgents: ["gate"],
            handlers: { idle },
            agents: [packedGate([need("first"), need("second")])],
            hooks,
          },
        ],
      }),
    ),
  )
})

const treeCounts = SqlClient.use(
  (sql) => sql`SELECT
  (SELECT count(*) FROM threads) threads, (SELECT count(*) FROM subagents) children,
  (SELECT count(*) FROM thread_env) env, (SELECT count(*) FROM files) files, (SELECT count(*) FROM file_chunks) chunks,
  (SELECT count(*) FROM queue) queued, (SELECT count(*) FROM subagent_waits) waits`,
)

const fixtureInstallation = (filename: string, directory = "subagents-parent-hooks-load-failure") => {
  const registry = Registry.layer(fixture(directory)).pipe(Layer.provide(PlatformLive))
  const services = Layer.merge(registry, storeAt(filename))
  return supervisorLayer().pipe(Layer.provideMerge(services))
}

const verifyFirstStart = (id: string, seq: number) =>
  Effect.gen(function* () {
    const supervisor = yield* ThreadSupervisor
    yield* supervisor.control(id).wake
    yield* supervisor.settled(id)
    const sql = yield* SqlClient
    const failed = yield* row(id)
    expect(failed).toMatchObject({
      run_state: "failed",
      run_reason: "fatal_error",
      initialized_at: null,
      start_failed_at: expect.any(Number),
      session_turns: 0,
      session_id: null,
    })
    expect(yield* sql`SELECT seq FROM queue WHERE thread_id=${id}`).toEqual([{ seq }])
    expect((yield* storedMessages(id)).messages).toStrictEqual([])
    expect(yield* sql`SELECT key FROM kv WHERE thread_id=${id} AND key='partially_installed'`).toStrictEqual([])
    yield* TestClock.adjust("1 second")
    expect((yield* row(id))?.run_since).toBe(failed?.run_since)
    expect((yield* row(id))?.start_failed_at).toBe(failed?.start_failed_at)
  })
