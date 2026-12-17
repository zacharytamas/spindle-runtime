import { describe, expect, it } from "@effect/vitest"
import { defineHook, ProviderError } from "@standardagents/spec"
import { Clock, Effect, Fiber, FileSystem, Layer, Path } from "effect"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { gate, project, sleep } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { RecordedRequest } from "#conformance/ScriptedProvider.ts"
import { PlatformLive } from "#platform"
import { invoke } from "#runtime/invocation/invoke.ts"
import { resolveWorkspace } from "#runtime/invocation/workspace.ts"
import { calls, fnTool, upwardSetup } from "#runtime/test/execution/upward-fixtures.ts"
import { interactiveSetup } from "#runtime/test/invocation/interactive-fixture.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"

const hostFor = Effect.fnUntraced(function* (setup: Setup, completion: "session" | "reply" = "session") {
  const path = yield* Path.Path
  const dir = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped()
  return {
    alias: "ask",
    tool: { agent: "assistant", project: path.resolve("memory"), input: "message" as const, completion },
    registry: registryOf(project(setup)),
    workspace: yield* resolveWorkspace(dir),
    deadline: (yield* Clock.monotonicTimeNanos) + 10_000_000_000n,
  }
})
const input = { message: "  question  " }

describe("invoke a registered agent", () => {
  it.effect("snapshots a structured request once for creation and one human message", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "reviewed" }])
      const seen: unknown[] = []
      let validations = 0
      const hook = defineHook({
        id: "capture",
        hook: "after_thread_created",
        execute: async (state) => {
          seen.push({ args: state.arguments, validations })
        },
      })
      const requiredSchema = z.object({
        input: z
          .strictObject({
            files: z.array(z.strictObject({ path: z.string(), line: z.number().nullable() })),
            fix: z.boolean(),
            focus: z.string().optional(),
          })
          .refine(() => {
            validations += 1
            return true
          }),
      })
      const host = yield* hostFor(
        { provider, prompt: { requiredSchema }, hooks: [hook], agent: { hooks: ["capture"] } },
        "reply",
      )
      const tool = { ...host.tool, input: "structured" as const }
      const path = yield* Path.Path
      yield* (yield* FileSystem.FileSystem).writeFileString(path.join(host.workspace.root, "agents.toml"), "bad toml")
      const payload = {
        files: [
          { path: "b", line: null },
          { path: "a", line: 0 },
        ],
        fix: false,
      }
      const original = structuredClone(payload)
      const call = invoke({ ...host, tool }, payload)
      payload.files.reverse()
      payload.fix = true
      expect(yield* call).toStrictEqual({ ok: true, text: "reviewed" })
      // Root creation validates once. Rendering the prompt later validates the stored arguments again.
      expect(seen).toStrictEqual([{ args: { input: original }, validations: 1 }])
      expect(provider.requests).toHaveLength(1)
      expect(provider.requests[0]?.messages.filter(({ role }) => role === "user")).toMatchObject([
        { content: JSON.stringify(original) },
      ])
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("keeps caller fields nested and private settings separate across concurrent structured calls", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const provider = new ScriptedProvider([{ text: "done" }, { text: "done" }])
      const seen: unknown[] = []
      const capture = defineHook({
        id: "capture",
        hook: "after_thread_created",
        execute: async (state) => {
          seen.push(state.arguments)
        },
      })
      const requiredSchema = z.object({
        input: z.strictObject({ message: z.string(), workspace: z.string(), config: z.boolean() }),
        workspace: z.string(),
        config: z.object({ format: z.string() }),
      })
      const host = yield* hostFor(
        { provider, prompt: { requiredSchema }, hooks: [capture], agent: { hooks: ["capture"] } },
        "reply",
      )
      const tool = { ...host.tool, input: "structured" as const, configId: "acme.expert" }
      const other = yield* resolveWorkspace(yield* fs.makeTempDirectoryScoped())
      const a = { message: "first", workspace: other.root, config: false }
      const b = { message: "second", workspace: host.workspace.root, config: true }
      yield* fs.writeFileString(path.join(host.workspace.root, "agents.toml"), '[agents."acme.expert"]\nformat="brief"')
      yield* fs.writeFileString(path.join(other.root, "agents.toml"), '[agents."acme.expert"]\nformat="long"')
      const results = yield* Effect.all(
        [invoke({ ...host, tool }, a), invoke({ ...host, tool, workspace: other }, b)],
        { concurrency: 2 },
      )
      expect(results).toStrictEqual([
        { ok: true, text: "done" },
        { ok: true, text: "done" },
      ])
      expect(seen).toHaveLength(2)
      expect(seen).toContainEqual({ input: a, workspace: host.workspace.root, config: { format: "brief" } })
      expect(seen).toContainEqual({ input: b, workspace: other.root, config: { format: "long" } })
      expect(provider.requests.map(({ messages }) => messages.at(-1)?.content).toSorted()).toEqual([
        JSON.stringify(a),
        JSON.stringify(b),
      ])
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("classifies the first root issue without exposing caller values or arbitrary schema diagnostics", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([])
      const requiredSchema = z
        .object({
          input: z.strictObject({ files: z.array(z.strictObject({ path: z.string() })).optional() }),
          workspace: z.string(),
          config: z.object({ format: z.string() }),
        })
        .superRefine(({ input: task, config }, ctx) => {
          if (task.files?.[0]?.path === "throw") {
            throw new Error("hidden exception")
          }
          const path = task.files ? ["input", "hidden path"] : []
          ctx.addIssue({ code: "custom", message: "hidden message", path })
          ctx.addIssue({ code: "custom", message: config.format, path: ["input"] })
        })
      const host = yield* hostFor({ provider, prompt: { requiredSchema } })
      const tool = { ...host.tool, input: "structured" as const, configId: "acme.expert" }
      const file = (yield* Path.Path).join(host.workspace.root, "agents.toml")
      const fs = yield* FileSystem.FileSystem
      const call = (payload: unknown) => invoke({ ...host, tool }, payload)
      expect(yield* call({})).toMatchObject({ code: "invalid_config", message: expect.stringContaining("format") })
      yield* fs.writeFileString(file, '[agents."acme.expert"]\nformat="hidden setting"')
      for (const [payload, code] of [
        [{ files: [{ path: "hidden value", hidden: true }] }, "invalid_input"],
        [{ hidden: true }, "invalid_input"],
        [{ files: [] }, "invalid_input"],
        [{}, "invalid_config"],
        [{ files: [{ path: "throw" }] }, "invalid_config"],
      ] as const) {
        const result = yield* call(payload)
        expect(result).toMatchObject({ ok: false, code })
        expect(JSON.stringify(result)).not.toContain("hidden")
      }
      expect(provider.requests).toHaveLength(0)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("accepts an empty task but rechecks its declaration on the next load", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "ok" }])
      const host = yield* hostFor(
        { provider, prompt: { requiredSchema: z.object({ input: z.strictObject({}) }) } },
        "reply",
      )
      const tool = { ...host.tool, input: "structured" as const }
      expect(yield* invoke({ ...host, tool }, {})).toStrictEqual({ ok: true, text: "ok" })
      expect(provider.requests[0]?.messages.at(-1)?.content).toBe("{}")
      const registry = registryOf(project({ provider, prompt: { requiredSchema: z.object({ input: z.object({}) }) } }))
      expect(yield* invoke({ ...host, tool, registry }, {})).toMatchObject({ code: "invalid_config" })
      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("rejects lossy or oversized structured payloads before project loading", () =>
    Effect.gen(function* () {
      const host = yield* hostFor({ provider: new ScriptedProvider([]) })
      const tool = { ...host.tool, input: "structured" as const }
      let loads = 0
      const registry = Layer.merge(
        host.registry,
        Layer.effectDiscard(
          Effect.sync(() => {
            loads += 1
          }),
        ),
      )
      const cycle: Record<string, unknown> = {}
      cycle.self = cycle
      for (const payload of [
        null,
        [],
        true,
        "text",
        cycle,
        { extra: undefined },
        { items: new Array(1) },
        { value: new Map() },
        { value: 1n },
        { value: Infinity },
        { value: Number.NaN },
        { values: [Number.MAX_SAFE_INTEGER + 1] },
        { value: "é".repeat(512 * 1024) },
      ]) {
        expect(yield* invoke({ ...host, tool, registry }, payload)).toMatchObject({ ok: false, code: "invalid_input" })
      }
      expect(loads).toBe(0)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("returns only the final session action and screens a late classification", () => {
    const provider = new ScriptedProvider([calls("finish")])
    const tools = {
      finish: fnTool(async (state) => {
        await state.stopSession({ result: "earlier" })
        await state.stopSession({ result: "answer with late-secret" })
        await state.setEnv("LATE", "late-secret", { type: "secret" })
      }),
    }
    return Effect.gen(function* () {
      const host = yield* hostFor({ provider, tools })
      expect(yield* invoke(host, input)).toStrictEqual({ ok: true, text: "answer with [redacted]" })
      expect(provider.requests).toHaveLength(1)
      expect(provider.requests[0]?.messages.at(-1)?.content).toBe(input.message)
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("session mode reports no_result when the stop tool asks a question", () => {
    const questions = [{ id: "target", prompt: "Which Node version does CI run?" }]
    const { provider, setup } = interactiveSetup([calls("ask_caller", { questions })])
    return Effect.gen(function* () {
      const host = yield* hostFor(setup)
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "no_result" })
      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("requires an explicit nonblank session result and never falls back to a reply or stored key", () => {
    const provider = new ScriptedProvider([calls("clear"), { text: "a human question" }, calls("blank")])
    const tools = {
      clear: fnTool(async (state) => {
        await state.setValue("answer", "stale")
        await state.stopSession({ result: "earlier" })
        await state.stopSession()
      }),
      blank: fnTool(async (state) => state.stopSession({ result: "   " })),
    }
    return Effect.gen(function* () {
      const host = yield* hostFor({ provider, tools })
      for (let i = 0; i < 3; i++) {
        expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "no_result" })
      }
      expect(provider.requests).toHaveLength(3)
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("reply mode selects the step that actually yielded, never a session result or forced turn", () => {
    const provider = new ScriptedProvider([
      { text: "preliminary", ...calls("check") },
      { text: "final" },
      calls("finish"),
      { text: "partial", ...calls("ask") },
    ])
    const tools = {
      check: fnTool(async () => {}),
      finish: fnTool(async (state) => state.stopSession({ result: "session" })),
      ask: fnTool(async (state) => {
        state.execution?.forceTurn("b")
      }),
    }
    return Effect.gen(function* () {
      const host = yield* hostFor({ provider, tools }, "reply")
      expect(yield* invoke(host, input)).toStrictEqual({ ok: true, text: "final" })
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "no_result" })
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "no_result" })
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("returns the completed reply stored after message hooks and rejects a failed message", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "draft" }, { text: "broken" }])
      const hook = defineHook({
        id: "edit",
        hook: "before_create_message",
        execute: async (_, message) => {
          if (message.content === "draft") {
            return { ...message, content: "edited" }
          }
          return message.content === "broken" ? { ...message, status: "failed" as const } : message
        },
      })
      const host = yield* hostFor({ provider, hooks: [hook], agent: { hooks: ["edit"] } }, "reply")
      expect(yield* invoke(host, input)).toStrictEqual({ ok: true, text: "edited" })
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "no_result" })
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("reads the final reply after hooks edit or delete the inserted message", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "draft" }, { text: "withdrawn" }])
      const hook = defineHook({
        id: "revise",
        hook: "after_create_message",
        execute: async (state, message) => {
          if (message.content === "draft") {
            await state.updateMessage(message.id, { content: "corrected" })
          }
          if (message.content === "withdrawn") {
            await state.deleteMessage(message.id)
          }
        },
      })
      const host = yield* hostFor({ provider, hooks: [hook], agent: { hooks: ["revise"] } }, "reply")
      expect(yield* invoke(host, input)).toStrictEqual({ ok: true, text: "corrected" })
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "no_result" })
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("validates caller input and settings before inference, and hides provider errors", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ reject: new ProviderError("private failure", "auth_error") }])
      const host = yield* hostFor({ provider }, "reply")
      const structured = { ...host, tool: { ...host.tool, input: "structured" as const } }
      expect(yield* invoke(structured, input)).toMatchObject({ ok: false, code: "invalid_config" })
      for (const payload of [null, {}, { message: "  " }, { message: 1 }, { ...input, workspace: "elsewhere" }]) {
        expect(yield* invoke(host, payload)).toMatchObject({ ok: false, code: "invalid_input" })
      }
      expect(yield* invoke({ ...host, tool: { ...host.tool, configId: "acme.test" } }, input)).toMatchObject({
        ok: false,
        code: "invalid_config",
      })
      expect(provider.requests).toHaveLength(0)
      const failure = yield* invoke(host, input)
      expect(failure).toMatchObject({ ok: false, code: "failed" })
      expect(JSON.stringify(failure)).not.toContain("private failure")
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("isolates concurrent workspace settings and rereads them for each invocation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const echo = (request: RecordedRequest) => ({
        text: typeof request.messages[0]?.content === "string" ? request.messages[0].content : "",
      })
      const provider = new ScriptedProvider([echo, echo, echo])
      const host = yield* hostFor(
        {
          provider,
          prompt: {
            prompt: [{ type: "env", property: "config" }],
            requiredSchema: z.object({
              workspace: z.string(),
              config: z.object({ format: z.string().default("default") }),
            }),
          },
        },
        "reply",
      )
      const tool = { ...host.tool, configId: "acme.expert" }
      const other = yield* resolveWorkspace(yield* fs.makeTempDirectoryScoped())
      const file = path.join(host.workspace.root, "agents.toml")
      const write = (format: string) => fs.writeFileString(file, `[agents."acme.expert"]\nformat="${format}"`)
      yield* write("brief")
      const results = yield* Effect.all(
        [invoke({ ...host, tool }, input), invoke({ ...host, tool, workspace: other }, input)],
        { concurrency: 2 },
      )
      expect(results).toStrictEqual([
        { ok: true, text: '{"format":"brief"}' },
        { ok: true, text: '{"format":"default"}' },
      ])
      yield* write("revised")
      expect(yield* invoke({ ...host, tool }, input)).toStrictEqual({ ok: true, text: '{"format":"revised"}' })
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("discards the first reply when the same flow continues to drain a queued message", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "first" }, { text: "second" }])
      const hook = defineHook({
        id: "continue",
        hook: "after_create_message",
        execute: async (state, message) => {
          if (message.content === "first") {
            await state.queueMessage({ role: "user", content: "another" })
          }
        },
      })
      const host = yield* hostFor({ provider, hooks: [hook], agent: { hooks: ["continue"] } }, "reply")
      expect(yield* invoke(host, input)).toStrictEqual({ ok: true, text: "second" })
      expect(provider.requests).toHaveLength(2)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("does not publish a result while work remains queued on the root or its child", () =>
    Effect.gen(function* () {
      const leaveWork = fnTool(async (state) => {
        await state.queueMessage({ role: "user", content: "later" })
        await state.stopSession({ result: "unpublishable" })
      })
      const tools = { leaveWork }
      const root = yield* hostFor({ provider: new ScriptedProvider([calls("leaveWork")]), tools })
      expect(yield* invoke(root, input)).toMatchObject({ ok: false, code: "failed" })
      const provider = new ScriptedProvider([
        calls("subagent_create", { agent: "asker", name: "one", arguments: { topic: "go" } }),
        { text: "parent result" },
      ])
      const { setup, provider: child } = upwardSetup([calls("leaveWork")], {
        tools,
        setup: {
          provider,
          side: {
            subagents: [
              { agent: "asker", blocking: true, parentCommunication: "explicit", initUserMessageProperty: "topic" },
            ],
          },
        },
      })
      const parent = yield* hostFor(setup, "reply")
      expect(yield* invoke(parent, input)).toMatchObject({ ok: false, code: "failed" })
      expect(provider.requests).toHaveLength(2)
      expect(child.requests).toHaveLength(1)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.live("discards both replies when a child wakes the root after the original delivery settles", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([
        calls("subagent_create", { agent: "asker", name: "one", arguments: { topic: "go" } }),
        { text: "original" },
        { text: "successor" },
      ])
      const notify = fnTool(async (state) => {
        const parent = await state.getParentThread()
        while ((await parent?.status())?.state === "running") {
          await sleep(5)
        }
        await state.stopSession({ result: "child", notifyParent: "later" })
      })
      const { setup } = upwardSetup([calls("notify")], {
        tools: { notify },
        setup: { provider, side: { subagents: [{ agent: "asker", initUserMessageProperty: "topic" }] } },
      })
      const host = yield* hostFor(setup, "reply")
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "failed" })
      expect(provider.requests).toHaveLength(3)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.live("a creation hook waiting on a child that needs a human never sends the root message", () =>
    Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "unexpected" }])
      const { setup, provider: child } = upwardSetup([{ text: "which package?" }], {
        setup: {
          provider,
          agent: { hooks: ["start"] },
          side: { subagents: [{ agent: "asker", blocking: true, initUserMessageProperty: "topic" }] },
        },
        hooks: [
          defineHook({
            id: "start",
            hook: "after_thread_created",
            execute: async (state) => {
              await state.invokeTool("subagent_create", {
                agent: "asker",
                name: "one",
                arguments: { topic: "question" },
              })
            },
          }),
        ],
      })
      const host = yield* hostFor(setup)
      expect(yield* invoke(host, input)).toMatchObject({ ok: false, code: "needs_input" })
      expect(provider.requests).toHaveLength(0)
      expect(child.requests).toHaveLength(1)
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("cancels only the owned invocation and refuses an already cancelled call", () => {
    const controller = new AbortController()
    return Effect.gen(function* () {
      const entered = gate()
      const release = gate()
      const provider = new ScriptedProvider([
        async () => {
          entered.release()
          await release.opened
          return { text: "late" }
        },
        { text: "other" },
      ])
      const host = yield* hostFor({ provider }, "reply")
      const owned = { ...host, signal: controller.signal }
      const waiting = yield* Effect.forkScoped(invoke(owned, input))
      yield* Effect.promise(() => entered.opened)
      const other = yield* Effect.forkScoped(invoke(host, input))
      controller.abort()
      expect(yield* Fiber.join(waiting)).toMatchObject({ ok: false, code: "cancelled" })
      release.release()
      expect(yield* Fiber.join(other)).toStrictEqual({ ok: true, text: "other" })
      expect(yield* invoke(owned, input)).toMatchObject({ ok: false, code: "cancelled" })
      expect(provider.requests).toHaveLength(2)
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("cancellation while closing the registry discards an already committed reply", () => {
    const controller = new AbortController()
    return Effect.gen(function* () {
      const provider = new ScriptedProvider([{ text: "too late" }])
      const host = yield* hostFor({ provider }, "reply")
      const closing = Layer.effectDiscard(Effect.addFinalizer(() => Effect.sync(() => controller.abort())))
      const registry = Layer.merge(host.registry, closing)
      const response = yield* invoke({ ...host, registry, signal: controller.signal }, input)
      expect(response).toMatchObject({ ok: false, code: "cancelled" })
      expect(provider.requests).toHaveLength(1)
    }).pipe(Effect.provide(PlatformLive))
  })

  it.effect("includes registry loading in the deadline", () =>
    Effect.gen(function* () {
      const host = yield* hostFor({ provider: new ScriptedProvider([]) })
      const registry = Layer.merge(host.registry, Layer.effectDiscard(Effect.never))
      const waiting = yield* Effect.forkScoped(invoke({ ...host, registry }, input))
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(waiting)).toMatchObject({ ok: false, code: "timeout" })
    }).pipe(Effect.provide(PlatformLive)),
  )

  it.effect("the deadline interrupts a creation hook before inference", () =>
    Effect.gen(function* () {
      const entered = gate()
      const release = gate()
      const provider = new ScriptedProvider([])
      const host = yield* hostFor({
        provider,
        agent: { hooks: ["pause"] },
        hooks: [
          defineHook({
            id: "pause",
            hook: "after_thread_created",
            execute: async () => {
              entered.release()
              await release.opened
            },
          }),
        ],
      })
      const waiting = yield* Effect.forkScoped(invoke(host, input))
      yield* Effect.promise(() => entered.opened)
      yield* TestClock.adjust("10 seconds")
      expect(yield* Fiber.join(waiting)).toMatchObject({ ok: false, code: "timeout" })
      release.release()
      expect(provider.requests).toHaveLength(0)
    }).pipe(Effect.provide(PlatformLive)),
  )
})
