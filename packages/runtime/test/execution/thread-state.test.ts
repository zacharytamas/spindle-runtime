import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { ExecutionState, SkillsNamespace, ThreadState } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { expectTypeOf } from "vitest"
import { ok, project, stubTool, using } from "#conformance/scenarios/harness.ts"
import { dualProject } from "#conformance/scenarios/sides/fixtures.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { registryOf, spindleDriver } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const methods = [
  "getMessages",
  "getMessage",
  "injectMessage",
  "updateMessage",
  "deleteMessage",
  "queueMessage",
  "loadModel",
  "loadPrompt",
  "loadAgent",
  "getPromptNames",
  "getAgentNames",
  "getModelNames",
  "getChildThread",
  "getParentThread",
  "env",
  "instanceEnv",
  "envType",
  "setEnv",
  "notifyParent",
  "setStatus",
  "stopSession",
  "queueTool",
  "invokeTool",
  "scheduleEffect",
  "getScheduledEffects",
  "removeScheduledEffect",
  "runAgent",
  "terminate",
  "emit",
  "getValue",
  "setValue",
  "getUserValue",
  "setUserValue",
  "listUserValues",
  "user",
  "writeFile",
  "readFile",
  "readFileStream",
  "statFile",
  "readdirFile",
  "unlinkFile",
  "mkdirFile",
  "rmdirFile",
  "moveFile",
  "renameFile",
  "getFileStats",
  "grepFiles",
  "findFiles",
  "getFileThumbnail",
  "status",
  "decide",
  "runCode",
] as const
const fields = [
  "threadId",
  "agentId",
  "userId",
  "createdAt",
  "children",
  "terminated",
  "arguments",
  "execution",
  "context",
  "skills",
] as const
const skillMethods = ["list", "get", "readFile", "install", "setEnabled", "remove"] as const
const executionMembers = [
  "flowId",
  "currentSide",
  "stepCount",
  "sideAStepCount",
  "sideBStepCount",
  "stopped",
  "stoppedBy",
  "messageHistory",
  "forceTurn",
  "stop",
  "abortSignal",
  "promptPath",
] as const

// Threads section 11.3 (specification/threads.md:602-604): a method that returns a promise throws on invalid
// parameters, so the call returns a promise and the promise rejects. A synchronous throw, a resolution, a storage
// error, or a crash on the wrong type inside the method does not count as a refusal.
const refusal = async (call: () => unknown): Promise<string> => {
  let returned: unknown
  try {
    returned = call()
  } catch (error) {
    return `threw synchronously: ${String(error)}`
  }
  if (!(returned instanceof Promise)) {
    return `returned ${String(returned)}, not a promise`
  }
  try {
    return `resolved ${JSON.stringify(await returned)}`
  } catch (error) {
    const tag = typeof error === "object" && error !== null ? Reflect.get(error, "_tag") : undefined
    if (tag === "SqlError") {
      return "rejected with a storage error"
    }
    const message = error instanceof Error ? error.message : String(error)
    if (/is not a function|Cannot read properties|Cannot destructure|is not iterable/u.test(message)) {
      return `crashed: ${message}`
    }
    return "refused"
  }
}

const refusals = async (calls: Record<string, () => unknown>) => {
  const outcomes: Record<string, string> = {}
  for (const [name, call] of Object.entries(calls)) {
    outcomes[name] = await refusal(call)
  }
  return outcomes
}

const allRefused = (calls: Record<string, unknown>) =>
  Object.fromEntries(Object.keys(calls).map((name) => [name, "refused"]))

const members = (value: object) => {
  const keys = new Set<PropertyKey>(Reflect.ownKeys(value))
  for (
    let parent = Object.getPrototypeOf(value);
    parent && parent !== Object.prototype;
    parent = Object.getPrototypeOf(parent)
  ) {
    for (const key of Reflect.ownKeys(parent)) {
      if (key !== "constructor") {
        keys.add(key)
      }
    }
  }
  return [...keys].map(String).toSorted()
}

describe("ThreadState", () => {
  it("exposes only the public spec members at rest and inside a tool", async () => {
    expectTypeOf<keyof ThreadState>().toEqualTypeOf<
      (typeof methods)[number] | (typeof fields)[number] | "runtimeStreams" | "_notPackableRuntimeContext"
    >()
    expectTypeOf<keyof ExecutionState>().toEqualTypeOf<(typeof executionMembers)[number]>()
    expectTypeOf<keyof SkillsNamespace>().toEqualTypeOf<(typeof skillMethods)[number]>()
    const inspect = (state: ThreadState) => ({
      state: members(state),
      skills: members(state.skills),
      execution: state.execution && members(state.execution),
      nonFunctions: [
        ...methods.filter((name) => typeof state[name] !== "function"),
        ...skillMethods.filter((name) => typeof state.skills[name] !== "function"),
      ],
    })
    let active: ReturnType<typeof inspect> | undefined
    const survey = defineTool({
      description: "Inspect the thread handle",
      execute: async (state: ThreadState) => {
        active = inspect(state)
        return ok("done")
      },
    })
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "survey", arguments: {} }] }, { text: "done" }])
    await using(spindleDriver, { provider, tools: { survey } }, async (session, thread) => {
      const expected = {
        state: [...fields, ...methods].toSorted(),
        skills: [...skillMethods].toSorted(),
        execution: null,
        nonFunctions: [],
      }
      expect(inspect(await session.state(thread))).toStrictEqual(expected)
      await session.send(thread, "go")
      expect(active).toStrictEqual({
        ...expected,
        execution: [...executionMembers].toSorted(),
      })
    })
  })

  it("returns the documented empty values on an unused root thread", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      await expect(state.getMessages()).resolves.toStrictEqual({ messages: [], total: 0, hasMore: false })
      await expect(state.getMessage("missing")).resolves.toBeNull()
      await expect(state.deleteMessage("missing")).resolves.toBe(false)
      await expect(state.getValue("missing")).resolves.toBeNull()
      await expect(state.getChildThread("missing")).resolves.toBeNull()
      await expect(state.getParentThread()).resolves.toBeNull()
      expect(state.children).toStrictEqual([])
      await expect(state.user()).resolves.toBeNull()
      await expect(state.envType("missing")).resolves.toBe("secret")
    })
  })

  it("redacts both the supplied secret and its stored Unicode spelling after setEnv", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      const supplied = "credential-\uD800-value"
      await state.setEnv("TOKEN", supplied)
      const stored = await state.env("TOKEN")
      expect(stored).toBe("credential-\uFFFD-value")
      const message = await state.injectMessage({ role: "user", content: `${supplied} and ${stored}` })
      expect(message.content).toBe("[redacted] and [redacted]")
    })
  })

  it("keeps a direct tool's secret declaration within its execution", async () => {
    const inspect = defineTool({
      description: "Read the effective type inside a direct call",
      variables: [{ name: "LABEL", type: "secret", required: true, description: "Private to this tool" }],
      execute: async (state: ThreadState) => ok(await state.envType("LABEL")),
    })
    await using(
      spindleDriver,
      { provider: new ScriptedProvider([]), prompt: { tools: [] }, tools: { inspect } },
      async (session, thread) => {
        const rest = await session.state(thread)
        await rest.setEnv("LABEL", "public-label", { type: "text" })
        await expect(rest.invokeTool("inspect", {})).resolves.toMatchObject({ status: "success", result: "secret" })
        await expect(rest.envType("LABEL")).resolves.toBe("text")
      },
    )
  })

  it("lists no definition names when the registry is empty", async () => {
    const session = await spindleDriver.load({ agents: [], prompts: [], models: [] })
    try {
      const state = await session.state(await session.createThread("assistant"))
      expect(state.getAgentNames()).toStrictEqual([])
      expect(state.getPromptNames()).toStrictEqual([])
      expect(state.getModelNames()).toStrictEqual([])
    } finally {
      await session.close()
    }
  })

  it("accepts omitted message options and distinguishes an absent instance variable from a required lookup", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      await expect(state.setStatus("ready")).resolves.toBeUndefined()
      const message = await state.injectMessage({ role: "user", content: "note" })
      expect(message).toMatchObject({ silent: false, metadata: {}, prompt: null })
      expect((await state.getMessages()).messages).toStrictEqual([message])
      await expect(state.updateMessage(message.id, {})).resolves.toStrictEqual(message)
      expect(state.instanceEnv).toBeTypeOf("function")
      await expect(state.instanceEnv?.("missing")).resolves.toBeUndefined()
      await expect(state.env("missing")).rejects.toThrow("has no value")
    })
  })

  it("rejects invalid pagination, keys, non-JSON values and unknown definition names", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      await expect(Reflect.apply(state.queueMessage, state, [{ role: "system", content: "go" }])).rejects.toMatchObject(
        { _tag: "QueueRefused" },
      )
      for (const metadata of [
        new Date(0),
        new Map(),
        new (class {
          label = "sample"
        })(),
      ]) {
        await expect(
          Reflect.apply(state.queueMessage, state, [{ role: "user", content: "go", metadata }]),
        ).rejects.toMatchObject({ _tag: "QueueRefused" })
      }
      expect(() => Reflect.apply(state.queueTool, state, ["noop", null])).toThrow(
        expect.objectContaining({ _tag: "InvalidArguments" }),
      )
      for (const options of [{ limit: -1 }, { offset: -1 }, { maxDepth: -1 }]) {
        await expect(state.getMessages(options)).rejects.toMatchObject({ _tag: "InvalidMessagesQuery" })
      }
      await expect(state.getValue("\uD800")).rejects.toMatchObject({ _tag: "KeyNotWellFormed" })
      await expect(state.setValue("\uD800", 1)).rejects.toMatchObject({ _tag: "KeyNotWellFormed" })
      await expect(state.setValue("bad", Infinity)).rejects.toMatchObject({ _tag: "ValueNotJson" })
      await expect(state.loadModel("absent")).rejects.toThrow("No model named absent")
      await expect(state.loadPrompt("absent")).rejects.toThrow("No prompt named absent")
      await expect(state.loadAgent("absent")).rejects.toThrow("No agent named absent")
    })
  })

  it.effect("propagates SQLite failures through every M1 storage-backed operation", () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      const sql = yield* SqlClient
      yield* sql`ALTER TABLE messages RENAME TO offline_messages`
      yield* sql`ALTER TABLE kv RENAME TO offline_kv`
      yield* sql`ALTER TABLE threads RENAME TO offline_threads`
      yield* Effect.promise(async () => {
        const operations = {
          getMessages: () => state.getMessages(),
          getMessage: () => state.getMessage("id"),
          injectMessage: () => state.injectMessage({ role: "user", content: "note" }),
          updateMessage: () => state.updateMessage("id", { content: "new" }),
          deleteMessage: () => state.deleteMessage("id"),
          getValue: () => state.getValue("key"),
          setValue: () => state.setValue("key", "value"),
          queueMessage: () => state.queueMessage({ role: "user", content: "go" }),
          status: () => state.status(),
          terminate: () => state.terminate(),
        }
        for (const [name, invoke] of Object.entries(operations)) {
          await expect(invoke(), name).rejects.toMatchObject({ _tag: "SqlError" })
        }
        expect(() => state.queueTool("noop", {})).toThrow(expect.objectContaining({ _tag: "SqlError" }))
      })
    }).pipe(
      Effect.provide(
        Layer.merge(
          registryOf(project({ provider: new ScriptedProvider([]), tools: { noop: stubTool("Do nothing", "ok") } })),
          Layer.provideMerge(supervisorLayer(), inMemory),
        ),
      ),
    ),
  )

  it.effect(
    "classifies prompt and tool-entry values using secret names from either side before the first request",
    () => {
      const providerA = new ScriptedProvider([{ text: "done" }])
      const providerB = new ScriptedProvider([])
      Object.assign(providerB.factory, { configSlots: { apiKey: { type: "secret", defaultEnv: "MODEL_KEY" } } })
      const setup = dualProject({
        providerA,
        providerB,
        tools: { noop: stubTool("No operation", "ok") },
        promptA: {
          prompt: "System text with prompt-marker",
          env: { SHARED_TOKEN: "prompt-marker" },
          tools: [{ name: "noop", env: { MODEL_KEY: "entry-marker" } }],
        },
        promptB: {
          variables: [{ name: "SHARED_TOKEN", type: "secret", required: false, description: "Shared token" }],
        },
      })
      return Effect.gen(function* () {
        const { id } = yield* createThread("pair")
        const secrets = new Set<string>()
        const { outcome } = yield* sendMessage(id, "go", { secrets, retries: 0, stepCap: 1 })
        expect(secrets.has("prompt-marker")).toBe(true)
        expect(secrets.has("entry-marker")).toBe(true)
        expect(providerA.requests[0]?.messages[0]).toStrictEqual({
          role: "system",
          content: "System text with [redacted]",
        })
        expect(outcome).toMatchObject({ status: "idle", reason: "max_total_steps", steps: 1 })
        expect(providerB.requests).toHaveLength(0)
        expect(providerA.requests).toHaveLength(1)
      }).pipe(Effect.provide(Layer.merge(registryOf(setup), Layer.provideMerge(supervisorLayer(), inMemory))))
    },
  )

  it.effect("an at-rest writer learns the valid side's secrets when its peer cannot prepare", () => {
    const setup = dualProject({
      providerA: new ScriptedProvider([]),
      providerB: new ScriptedProvider([]),
      promptA: { variables: [{ name: "SIDE_TOKEN", type: "secret", required: false, description: "Token" }] },
      promptB: { model: "missing" },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("pair")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(() => state.injectMessage({ role: "user", content: "marker-one" }))
      const stored = yield* Effect.promise(() => state.getMessages())
      expect(stored.messages.map((message) => message.content)).toStrictEqual(["[redacted]"])
    }).pipe(
      Effect.provide(
        Layer.mergeAll(registryOf(setup), Layer.provideMerge(supervisorLayer(), inMemory)).pipe(
          Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord({ SIDE_TOKEN: "marker-one" }))),
        ),
      ),
    )
  })

  it.effect("an unreadable provider setting leaves the other settings available for redaction", () => {
    const provider = new ScriptedProvider([])
    Object.assign(provider.factory, {
      configSlots: {
        first: { type: "secret", defaultEnv: "UNREADABLE" },
        second: { type: "secret", defaultEnv: "READABLE" },
      },
    })
    return Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      const written = yield* Effect.promise(() => state.injectMessage({ role: "user", content: "marker-two" }))
      expect(written.content).toBe("[redacted]")
      const delivery = yield* sendMessage(id, "go")
      expect(delivery.outcome?.error?.message).toContain("Instance environment read failed for UNREADABLE")
    }).pipe(
      Effect.provide(
        Layer.mergeAll(registryOf(project({ provider })), Layer.provideMerge(supervisorLayer(), inMemory)).pipe(
          Layer.provideMerge(
            ConfigProvider.layer(
              ConfigProvider.make((path) =>
                path[0] === "UNREADABLE"
                  ? Effect.fail(new ConfigProvider.SourceError({ message: "read failed" }))
                  : Effect.succeed(path[0] === "READABLE" ? ConfigProvider.makeValue("marker-two") : undefined),
              ),
            ),
          ),
        ),
      ),
    )
  })

  // Threads section 2.3 (specification/threads.md:227-230): instanceEnv "returns `undefined` when the key is not
  // configured and rejects when the runtime cannot read its instance environment". One provider serves all three keys,
  // so the rejection comes from the failing read and from nothing else in the setup.
  it.effect("instanceEnv rejects when its configuration source fails and resolves undefined for an absent key", () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(async () => {
        const settle = (name: string) =>
          (state.instanceEnv?.(name) ?? Promise.resolve("no instanceEnv")).then(
            (value) => ({ resolved: value }),
            () => ({ rejected: true }),
          )
        await expect(settle("SPINDLE_PRESENT")).resolves.toStrictEqual({ resolved: "present value" })
        await expect(settle("SPINDLE_ABSENT")).resolves.toStrictEqual({ resolved: undefined })
        await expect(settle("SPINDLE_UNREADABLE")).resolves.toStrictEqual({ rejected: true })
        await expect(state.env("SPINDLE_UNREADABLE")).rejects.toThrow("read failed")
        await expect(state.env("SPINDLE_ABSENT")).rejects.toThrow("has no value")
      })
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          registryOf(project({ provider: new ScriptedProvider([]) })),
          Layer.provideMerge(supervisorLayer(), inMemory),
          ConfigProvider.layer(
            ConfigProvider.make((path) =>
              path[0] === "SPINDLE_UNREADABLE"
                ? Effect.fail(new ConfigProvider.SourceError({ message: "the configuration store is offline" }))
                : Effect.succeed(path[0] === "SPINDLE_PRESENT" ? ConfigProvider.makeValue("present value") : undefined),
            ),
          ),
        ),
      ),
    ),
  )

  // Only the read that a caller asks for rejects. A variable that a prompt declares and nobody reads must not fail
  // the creation of a thread, which has stored its row by then, or a run that never uses the variable.
  it.effect("creates a thread and runs it when a declared variable that nothing reads cannot be read", () =>
    Effect.gen(function* () {
      const { id } = yield* createThread("assistant")
      const state = yield* stateAtRest(id)
      yield* Effect.promise(async () => await expect(state.getMessages()).resolves.toMatchObject({ messages: [] }))
      const supervisor = yield* ThreadSupervisor
      expect((yield* supervisor.send(id, "go")).outcome).toMatchObject({ status: "idle", steps: 1 })
      const sql = yield* SqlClient
      expect(yield* sql`SELECT count(*) AS threads FROM threads`).toEqual([{ threads: 1 }])
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          registryOf(
            project({
              provider: new ScriptedProvider([{ text: "done" }]),
              prompt: {
                variables: [{ name: "SPINDLE_UNREADABLE", type: "text", required: false, description: "Never read" }],
              },
            }),
          ),
          Layer.provideMerge(supervisorLayer(), inMemory),
          ConfigProvider.layer(
            ConfigProvider.make((path) =>
              path[0] === "SPINDLE_UNREADABLE"
                ? Effect.fail(new ConfigProvider.SourceError({ message: "the configuration store is offline" }))
                : Effect.undefined,
            ),
          ),
        ),
      ),
    ),
  )

  it("refuses an unknown message order and reads each legal order", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      const first = await state.injectMessage({ role: "user", content: "first" })
      const second = await state.injectMessage({ role: "user", content: "second" })
      const ids = async (options?: Parameters<ThreadState["getMessages"]>[0]) =>
        (await state.getMessages(options)).messages.map((message) => message.id)
      // Messages section 2.1 (specification/threads/messages.md:98): order is 'asc' or 'desc', and 'desc' is the default.
      await expect(ids({ order: "asc" })).resolves.toStrictEqual([first.id, second.id])
      await expect(ids({ order: "desc" })).resolves.toStrictEqual([second.id, first.id])
      await expect(ids({})).resolves.toStrictEqual([second.id, first.id])
      await expect(ids()).resolves.toStrictEqual([second.id, first.id])
      const calls = {
        sideways: () => Reflect.apply(state.getMessages, state, [{ order: "sideways" }]),
        uppercase: () => Reflect.apply(state.getMessages, state, [{ order: "ASC" }]),
        number: () => Reflect.apply(state.getMessages, state, [{ order: 1 }]),
      }
      await expect(refusals(calls)).resolves.toStrictEqual(allRefused(calls))
    })
  })

  it("refuses a message id or a value key that is not a string", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      const message = await state.injectMessage({ role: "user", content: "kept" })
      const doomed = await state.injectMessage({ role: "user", content: "deleted" })
      // The package declares getMessage(messageId: string), deleteMessage(messageId: string),
      // updateMessage(messageId: string, ...), getValue(key: string) and setValue(key: string, value).
      const calls = {
        "getMessage()": () => Reflect.apply(state.getMessage, state, []),
        "getMessage(42)": () => Reflect.apply(state.getMessage, state, [42]),
        "getMessage(null)": () => Reflect.apply(state.getMessage, state, [null]),
        "deleteMessage(42)": () => Reflect.apply(state.deleteMessage, state, [42]),
        "deleteMessage(null)": () => Reflect.apply(state.deleteMessage, state, [null]),
        "updateMessage(42)": () => Reflect.apply(state.updateMessage, state, [42, { content: "x" }]),
        "getValue(42)": () => Reflect.apply(state.getValue, state, [42]),
        "getValue(null)": () => Reflect.apply(state.getValue, state, [null]),
        "setValue(42)": () => Reflect.apply(state.setValue, state, [42, "stored"]),
        "setValue(null)": () => Reflect.apply(state.setValue, state, [null, "stored"]),
      }
      await expect(refusals(calls)).resolves.toStrictEqual(allRefused(calls))
      // A refused write stores nothing under the key that the number or null would become as text.
      await expect(state.getValue("42")).resolves.toBeNull()
      await expect(state.getValue("null")).resolves.toBeNull()
      await expect(state.getMessage(message.id)).resolves.toStrictEqual(message)
      await expect(state.deleteMessage(doomed.id)).resolves.toBe(true)
      await expect(state.getMessage(doomed.id)).resolves.toBeNull()
      await state.setValue("key", "value")
      await expect(state.getValue("key")).resolves.toBe("value")
    })
  })

  it("rejects injectMessage(null) through its promise instead of throwing", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      // The package declares injectMessage(input: InjectMessageInput): Promise<Message>.
      const calls = {
        "injectMessage(null)": () => Reflect.apply(state.injectMessage, state, [null]),
        "injectMessage()": () => Reflect.apply(state.injectMessage, state, []),
        "injectMessage(text)": () => Reflect.apply(state.injectMessage, state, ["hello"]),
      }
      await expect(refusals(calls)).resolves.toStrictEqual(allRefused(calls))
      expect((await state.getMessages()).total).toBe(0)
      const message = await state.injectMessage({ role: "user", content: "legal" })
      expect((await state.getMessages()).messages).toStrictEqual([message])
    })
  })

  it("refuses wrong-typed message options, inputs and updates and stores nothing for them", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      const message = await state.injectMessage({ role: "user", content: "kept", metadata: { a: 1 } })
      // The package declares GetMessagesOptions { includeSilent?: boolean, ... }, InjectMessageInput { role: 'user' |
      // 'assistant' | 'system', content: string, silent?: boolean, metadata?: Record<string, unknown> }, and
      // MessageUpdates { content?: string, metadata?: Record<string, unknown> }.
      const calls = {
        "getMessages(null)": () => Reflect.apply(state.getMessages, state, [null]),
        "getMessages(text)": () => Reflect.apply(state.getMessages, state, ["recent"]),
        "getMessages(includeSilent text)": () => Reflect.apply(state.getMessages, state, [{ includeSilent: "yes" }]),
        "injectMessage(role wrong)": () => Reflect.apply(state.injectMessage, state, [{ role: "wrong", content: "x" }]),
        "injectMessage(number content)": () =>
          Reflect.apply(state.injectMessage, state, [{ role: "user", content: 42 }]),
        "injectMessage(role tool)": () => Reflect.apply(state.injectMessage, state, [{ role: "tool", content: "x" }]),
        "injectMessage(silent text)": () =>
          Reflect.apply(state.injectMessage, state, [{ role: "user", content: "x", silent: "yes" }]),
        "injectMessage(metadata number)": () =>
          Reflect.apply(state.injectMessage, state, [{ role: "user", content: "x", metadata: 42 }]),
        "updateMessage(id, number content)": () =>
          Reflect.apply(state.updateMessage, state, [message.id, { content: 42 }]),
        "updateMessage(id, null)": () => Reflect.apply(state.updateMessage, state, [message.id, null]),
        "injectMessage(metadata array)": () =>
          Reflect.apply(state.injectMessage, state, [{ role: "user", content: "x", metadata: ["x"] }]),
        "updateMessage(id, metadata array)": () =>
          Reflect.apply(state.updateMessage, state, [message.id, { metadata: ["x"] }]),
        "updateMessage(id, metadata number)": () =>
          Reflect.apply(state.updateMessage, state, [message.id, { metadata: 42 }]),
      }
      await expect(refusals(calls)).resolves.toStrictEqual(allRefused(calls))
      expect((await state.getMessages({ includeSilent: true })).messages).toStrictEqual([message])
      const silent = await state.injectMessage({ role: "system", content: "s", silent: true, metadata: { b: 2 } })
      expect((await state.getMessages({ includeSilent: false })).messages).toStrictEqual([message])
      expect((await state.getMessages({ includeSilent: true })).total).toBe(2)
      await expect(state.updateMessage(silent.id, { metadata: { c: 3 } })).resolves.toMatchObject({
        metadata: { b: 2, c: 3 },
      })
    })
  })

  it("refuses wrong-typed names on getChildThread, instanceEnv, envType and setStatus", async () => {
    await using(spindleDriver, { provider: new ScriptedProvider([]) }, async (session, thread) => {
      const state = await session.state(thread)
      // The package declares getChildThread(referenceId: string), instanceEnv?(propertyName: string),
      // envType(propertyName: string) and setStatus(status: string).
      const calls = {
        "loadModel(42)": () => Reflect.apply(state.loadModel, state, [42]),
        "loadAgent(null)": () => Reflect.apply(state.loadAgent, state, [null]),
        "env(42)": () => Reflect.apply(state.env, state, [42]),
        "instanceEnv(42)": () => Reflect.apply(state.instanceEnv ?? (() => undefined), state, [42]),
        "getChildThread(42)": () => Reflect.apply(state.getChildThread, state, [42]),
        "getChildThread()": () => Reflect.apply(state.getChildThread, state, []),
        "instanceEnv(null)": () => Reflect.apply(state.instanceEnv ?? (() => undefined), state, [null]),
        "envType(42)": () => Reflect.apply(state.envType, state, [42]),
        "setStatus(42)": () => Reflect.apply(state.setStatus, state, [42]),
        "setStatus()": () => Reflect.apply(state.setStatus, state, []),
      }
      await expect(refusals(calls)).resolves.toStrictEqual(allRefused(calls))
      await expect(state.getChildThread("missing")).resolves.toBeNull()
      await expect(state.instanceEnv?.("SPINDLE_TEST_ABSENT_VARIABLE")).resolves.toBeUndefined()
      await expect(state.envType("missing")).resolves.toBe("secret")
      await expect(state.setStatus("ready")).resolves.toBeUndefined()
      // setStatus(status: string): the empty string is a string, and threads.md:542 makes the call a no-op here.
      await expect(state.setStatus("")).resolves.toBeUndefined()
    })
  })

  it("refuses invokeTool arguments that are not an object inside a calling tool", async () => {
    let outcomes: Record<string, string> = {}
    let legal: unknown[] = []
    const caller = defineTool({
      description: "Invoke noop with each kind of arguments",
      uses: ["noop"] as string[],
      execute: async (state: ThreadState) => {
        // Threads section 12 declares invokeTool(toolName: string, args: Record<string, unknown>), and the package
        // lets a tool with a uses list leave the arguments out. Tools section 2.1 (specification/tools.md:44) turns
        // only an undeclared target into an error result, so wrong-typed arguments reject.
        outcomes = await refusals({
          "invokeTool(42, {})": () => Reflect.apply(state.invokeTool, state, [42, {}]),
          "invokeTool(noop, null)": () => Reflect.apply(state.invokeTool, state, ["noop", null]),
          "invokeTool(noop, 42)": () => Reflect.apply(state.invokeTool, state, ["noop", 42]),
          "invokeTool(noop, [])": () => Reflect.apply(state.invokeTool, state, ["noop", []]),
          "invokeTool(noop, text)": () => Reflect.apply(state.invokeTool, state, ["noop", "text"]),
        })
        legal = [await state.invokeTool("noop", {}), await Reflect.apply(state.invokeTool, state, ["noop"])]
        return ok("done")
      },
    })
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "caller", arguments: {} }] }, { text: "done" }])
    await using(
      spindleDriver,
      { provider, tools: { caller, noop: stubTool("Do nothing", "ok") }, prompt: { tools: ["caller"] } },
      async (session, thread) => {
        await session.send(thread, "go")
        expect(outcomes).toStrictEqual(
          allRefused({
            "invokeTool(42, {})": 0,
            "invokeTool(noop, null)": 0,
            "invokeTool(noop, 42)": 0,
            "invokeTool(noop, [])": 0,
            "invokeTool(noop, text)": 0,
          }),
        )
        expect(legal).toStrictEqual([
          { status: "success", result: "ok" },
          { status: "success", result: "ok" },
        ])
      },
    )
  })

  it.effect(
    "rules 6, 7: state.context is shared across delivery hooks, prompt hooks, and tools without leaking into thread arguments",
    () => {
      const seen: unknown[] = []
      const hooks = [
        defineHook({
          hook: "before_create_message",
          id: "ctx_delivery",
          execute: async (state, message) => {
            if (message.role === "user") {
              state.context.shirt_size = "XL"
              state.context.fromDelivery = "yes"
              seen.push(["delivery", state.arguments, { ...state.context }])
            }
            return message
          },
        }),
        defineHook({
          hook: "filter_messages",
          id: "ctx_prompt",
          execute: async (state, messages) => {
            if (state.execution?.stepCount === 0) {
              state.context.fromPrompt = "yes"
              seen.push(["prompt", state.arguments, { ...state.context }])
            }
            return messages
          },
        }),
      ]
      const inspect_ctx = defineTool({
        description: "Inspect context and arguments",
        execute: async (state: ThreadState) => {
          state.context.fromTool = "yes"
          seen.push(["tool", state.arguments, { ...state.context }])
          return ok("done")
        },
      })
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "inspect_ctx", arguments: {} }] },
        { text: "run 1 done" },
        { text: "run 2 done" },
      ])
      return Effect.gen(function* () {
        const threads = yield* ThreadStore
        const sql = yield* SqlClient
        const thread = yield* threads.createThread({ agentId: "assistant", arguments: { shirt_size: "L" } })
        yield* sendMessage(thread.id, "first")
        const rest = yield* stateAtRest(thread.id)
        expect(rest.arguments).toStrictEqual({ shirt_size: "L" })
        expect(rest.context).toStrictEqual({})
        expect(yield* sql<{ arguments: string }>`SELECT arguments FROM threads WHERE id = ${thread.id}`).toEqual([
          { arguments: '{"shirt_size":"L"}' },
        ])
        yield* sendMessage(thread.id, "second")
        expect(seen).toStrictEqual([
          ["delivery", { shirt_size: "L" }, { shirt_size: "XL", fromDelivery: "yes" }],
          ["prompt", { shirt_size: "L" }, { shirt_size: "XL", fromDelivery: "yes", fromPrompt: "yes" }],
          ["tool", { shirt_size: "L" }, { shirt_size: "XL", fromDelivery: "yes", fromPrompt: "yes", fromTool: "yes" }],
          ["delivery", { shirt_size: "L" }, { shirt_size: "XL", fromDelivery: "yes" }],
          ["prompt", { shirt_size: "L" }, { shirt_size: "XL", fromDelivery: "yes", fromPrompt: "yes" }],
        ])
      }).pipe(
        Effect.provide(
          Layer.merge(
            registryOf(
              project({
                provider,
                tools: { inspect_ctx },
                hooks,
                agent: { hooks: ["ctx_delivery"] },
                prompt: { hooks: ["ctx_prompt"] },
              }),
            ),
            Layer.provideMerge(supervisorLayer(), inMemory),
          ),
        ),
      )
    },
  )
})
