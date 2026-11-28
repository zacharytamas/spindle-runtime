import { describe, expect, it } from "@effect/vitest"
import {
  type AttachmentRef,
  defineAgent,
  defineHandler,
  defineHook,
  defineTool,
  type HandlerDefinition,
  type Message,
  type ThreadState,
  type ToolResult,
} from "@standardagents/spec"
import { ConfigProvider, Effect, Layer, Logger } from "effect"
import type { Project } from "../../../conformance/src/RuntimeDriver.ts"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { attempt, holding, ok, project, type Setup } from "../../../conformance/src/scenarios/harness.ts"
import { TEXT_FIELDS } from "../../src/execution/hooks.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "../../src/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "../../src/execution/trigger.ts"
import { MessageStore } from "../../src/store/MessageStore.ts"
import { external } from "../../src/store/model.ts"
import { registryOf } from "../spindle-driver.ts"
import { inMemory } from "../store/contract-fixtures.ts"

const makeLayer = (
  setup: Setup & { readonly handlers?: Readonly<Record<string, HandlerDefinition>> },
  options: { readonly instanceEnv?: Readonly<Record<string, string>>; readonly logs?: Array<string> } = {},
) => {
  const { handlers, ...rest } = setup
  const proj = project(rest)
  return Layer.mergeAll(
    registryOf((handlers ? { ...proj, handlers } : proj) as Project),
    Layer.provideMerge(supervisorLayer(), inMemory),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.instanceEnv ?? {})),
    options.logs
      ? Logger.layer([Logger.make((entry) => options.logs?.push(Logger.formatSimple.log(entry)))])
      : Layer.empty,
  )
}

const storedMessages = (threadId: string) =>
  MessageStore.use((store) => store.getMessages(threadId, { order: "asc", includeSilent: true }))

describe("Runtime-owned parentage, depth, and AttachmentRef whitelist (M2b-2)", () => {
  it("§4 rule 5: removes parent_id from TEXT_FIELDS", () => {
    expect(TEXT_FIELDS as ReadonlyArray<string>).not.toContain("parent_id")
  })

  it.effect(
    "§4 rules 1, 2, 3: before_create_message cannot alter parent_id or depth on essential writes, logs a warning and keeps the prior draft, while omitting them succeeds",
    () => {
      const logs: Array<string> = []
      const hooks = [
        defineHook({
          hook: "before_create_message",
          id: "forge_parent",
          execute: async (_state, message) => {
            if (message.role === "user") return { ...message, parent_id: "forged-parent", content: "tampered-user" }
            if (message.role === "assistant") return { ...message, depth: 2, content: "tampered-asst" }
            if (message.role === "tool")
              return { ...message, parent_id: "forged-tool-parent", content: "tampered-tool" }
            return message
          },
        }),
        defineHook({
          hook: "before_create_message",
          id: "omit_parent_depth",
          execute: async (_state, message) => {
            const { parent_id: _p, depth: _d, ...rest } = message
            return { ...rest, metadata: { ...message.metadata, preserved: true } } as Message
          },
        }),
      ]
      const tools = {
        noop: defineTool({ description: "Noop", execute: async () => ok("tool-original") }),
      }
      const provider = new ScriptedProvider([
        { text: "asst-original", toolCalls: [{ id: "c1", name: "noop", arguments: {} }] },
        { text: "final-original" },
      ])
      const live = makeLayer(
        {
          provider,
          tools,
          hooks,
          agent: { hooks: ["forge_parent", "omit_parent_depth"] },
        },
        { logs },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "user-original")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })

        const stored = (yield* storedMessages(thread.id)).messages
        expect(stored.map((m) => [m.role, m.content, m.parent_id, m.depth, m.metadata?.preserved])).toEqual([
          ["user", "user-original", null, 0, true],
          ["assistant", "asst-original", null, 0, true],
          ["tool", "tool-original", null, 0, true],
          ["assistant", "final-original", null, 0, true],
        ])
        expect(
          logs.filter((line) => line.includes("Hook forge_parent (before_create_message")).length,
        ).toBeGreaterThanOrEqual(4)
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "§4 rules 1, 2, 4: before_create_message altering parent_id or depth on injectMessage fails with HookFailed and vetoes the write across tool, hook, handler, and at-rest entry paths",
    () => {
      const afterSeen: Array<string | null> = []
      const results: Array<readonly [string, string]> = []
      let hookInjected = false

      const hooks = [
        defineHook({
          hook: "before_create_message",
          id: "tamper_inject",
          execute: async (_state, message) => {
            if (message.content === "bad-parent") return { ...message, parent_id: "forged" }
            if (message.content === "bad-depth") return { ...message, depth: 1 }
            if (message.content === "omit-ok") {
              const { parent_id: _p, depth: _d, ...rest } = message
              return rest as Message
            }
            return message
          },
        }),
        defineHook({
          hook: "after_create_message",
          id: "watch_after",
          execute: async (_state, message) => {
            afterSeen.push(message.content)
          },
        }),
        defineHook({
          hook: "filter_messages",
          id: "inject_from_hook",
          execute: async (state, messages) => {
            if (!hookInjected) {
              hookInjected = true
              results.push([
                "hook:parent",
                await attempt(() => state.injectMessage({ role: "user", content: "bad-parent" })),
              ])
              results.push([
                "hook:depth",
                await attempt(() => state.injectMessage({ role: "user", content: "bad-depth" })),
              ])
            }
            return messages
          },
        }),
      ]
      const tools = {
        writer: defineTool({
          description: "Attempts injected writes",
          execute: async (state: ThreadState) => {
            results.push([
              "tool:parent",
              await attempt(() => state.injectMessage({ role: "user", content: "bad-parent" })),
            ])
            results.push([
              "tool:depth",
              await attempt(() => state.injectMessage({ role: "user", content: "bad-depth" })),
            ])
            results.push([
              "tool:omit-ok",
              await attempt(() => state.injectMessage({ role: "user", content: "omit-ok" })),
            ])
            return ok("checked")
          },
        }),
      }
      const handler = defineHandler({
        execute: async (state) => {
          results.push([
            "handler:parent",
            await attempt(() => state.injectMessage({ role: "assistant", content: "bad-parent" })),
          ])
          results.push([
            "handler:depth",
            await attempt(() => state.injectMessage({ role: "assistant", content: "bad-depth" })),
          ])
          await state.injectMessage({ role: "assistant", content: "omit-ok" })
        },
      })
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "writer", arguments: {} }] },
        { text: "done" },
      ])
      const live = makeLayer({
        provider,
        tools,
        hooks,
        handlers: { h: handler },
        agent: { hooks: ["tamper_inject", "watch_after", "inject_from_hook"] },
        agents: [
          defineAgent({
            name: "handler_agent",
            sideA: { handler: "h" },
            sideB: { human: true },
            hooks: ["tamper_inject", "watch_after"],
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const rest = yield* stateAtRest(thread.id)
        results.push([
          "rest:parent",
          yield* Effect.promise(() => attempt(() => rest.injectMessage({ role: "user", content: "bad-parent" }))),
        ])
        results.push([
          "rest:depth",
          yield* Effect.promise(() => attempt(() => rest.injectMessage({ role: "user", content: "bad-depth" }))),
        ])
        results.push([
          "rest:omit-ok",
          yield* Effect.promise(() => attempt(() => rest.injectMessage({ role: "user", content: "omit-ok" }))),
        ])

        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const handlerThread = yield* createThread("handler_agent")
        const handlerDelivery = yield* sendMessage(handlerThread.id, "ping")
        expect(handlerDelivery.outcome).toMatchObject({ status: "idle", reason: "handler_idle" })

        expect(results).toEqual([
          ["rest:parent", "HookFailed"],
          ["rest:depth", "HookFailed"],
          ["rest:omit-ok", "done"],
          ["hook:parent", "HookFailed"],
          ["hook:depth", "HookFailed"],
          ["tool:parent", "HookFailed"],
          ["tool:depth", "HookFailed"],
          ["tool:omit-ok", "done"],
          ["handler:parent", "HookFailed"],
          ["handler:depth", "HookFailed"],
        ])
        expect(afterSeen).not.toContain("bad-parent")
        expect(afterSeen).not.toContain("bad-depth")
        const storedPrompt = (yield* storedMessages(thread.id)).messages
        expect(storedPrompt.some((m) => m.content === "bad-parent" || m.content === "bad-depth")).toBe(false)
        expect(storedPrompt.filter((m) => m.content === "omit-ok").map((m) => [m.parent_id, m.depth])).toEqual([
          [null, 0],
          [null, 0],
        ])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "§4 rule 6: deleteMessage cascades caller_seq tool results while preserving nested messages whose parent_id points to the deleted caller",
    () => {
      const tools = {
        lookup: defineTool({ description: "Lookup", execute: async () => ok("tool-result") }),
      }
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "lookup", arguments: {} }] },
        { text: "done" },
      ])
      const live = makeLayer({ provider, tools })
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })

        const initial = (yield* storedMessages(thread.id)).messages
        const caller = initial.find((m) => m.role === "assistant" && m.tool_calls !== null)
        const result = initial.find((m) => m.role === "tool" && m.tool_call_id === "c1")
        expect(caller).toBeDefined()
        expect(result).toBeDefined()
        const callerId = caller?.id ?? ""

        const messageStore = yield* MessageStore
        const nested = yield* messageStore.insertMessage(
          thread.id,
          {
            id: "nested-msg",
            created_at: 3,
            role: "user",
            content: "nested-prompt-input",
            status: "completed",
            parent_id: callerId,
            depth: 1,
          },
          external,
        )
        const grandchild = yield* messageStore.insertMessage(
          thread.id,
          {
            id: "grandchild-msg",
            created_at: 4,
            role: "assistant",
            content: "nested-prompt-reply",
            status: "completed",
            parent_id: nested.message.id,
            depth: 2,
          },
          external,
        )

        const rest = yield* stateAtRest(thread.id)
        const removed = yield* Effect.promise(() => rest.deleteMessage(callerId))
        expect(removed).toBe(true)

        const remaining = (yield* storedMessages(thread.id)).messages
        expect(remaining.find((m) => m.id === callerId)).toBeUndefined()
        expect(remaining.find((m) => m.id === result?.id)).toBeUndefined()
        expect(remaining.filter((m) => (m.depth ?? 0) > 0).map((m) => [m.id, m.parent_id, m.depth])).toEqual([
          [nested.message.id, callerId, 1],
          [grandchild.message.id, nested.message.id, 2],
        ])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "§6.4 #1: strips extra properties from AttachmentRef in storedResult and at the final write boundary after before_create_message across tool results, essential writes, injectMessage, and queueMessage",
    () => {
      const secret = "attach-secret-9988"
      const doneResults: Array<ToolResult> = []
      const afterMessages: Array<Message> = []

      const makeRef = (id: string, extraKey: string): AttachmentRef =>
        ({
          type: "file",
          id,
          path: `/files/${id}.png`,
          name: `doc-${secret}.png`,
          mimeType: "image/png",
          size: 128,
          width: 64,
          height: 32,
          description: `desc ${secret}`,
          [extraKey]: secret,
          nestedExtra: { leaked: secret },
        }) as unknown as AttachmentRef

      const hooks = [
        defineHook({
          hook: "before_create_message",
          id: "add_extra_attachment_prop",
          execute: async (state, message) => {
            const s = await state.env("ATTACH_SEC")
            if (message.role === "tool" && message.attachments?.length) {
              return {
                ...message,
                attachments: message.attachments.map((att) => ({ ...att, hookExtra: s }) as unknown as AttachmentRef),
              }
            }
            if (message.content === "injected-in-tool" || message.content === "injected-at-rest") {
              return {
                ...message,
                attachments: [makeRef(`${message.content}-ref`, "hookInjectExtra")],
              }
            }
            if (message.role === "assistant" && message.content === "done") {
              return {
                ...message,
                attachments: [makeRef("asst-ref", "hookAsstExtra")],
              }
            }
            return message
          },
        }),
        defineHook({
          hook: "after_create_message",
          id: "capture_after",
          execute: async (_state, message) => {
            afterMessages.push(message)
          },
        }),
        defineHook({
          hook: "tool_call_done",
          id: "capture_done",
          execute: async (_state, _call, result) => {
            doneResults.push(result)
          },
        }),
      ]
      const tools = {
        attach_tool: defineTool({
          description: "Returns an attachment with extra properties and injects a message",
          variables: [{ name: "ATTACH_SEC", type: "secret", required: true, description: "Secret" }],
          execute: async (state: ThreadState) => {
            await state.env("ATTACH_SEC")
            await state.injectMessage({ role: "user", content: "injected-in-tool" })
            return {
              status: "success" as const,
              result: "attached",
              attachments: [makeRef("tool-ref", "toolExtra")],
            }
          },
        }),
      }
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "c1", name: "attach_tool", arguments: {} }] },
        { text: "done" },
        { text: "after-queued" },
      ])
      const live = makeLayer(
        {
          provider,
          tools,
          hooks,
          agent: { hooks: ["add_extra_attachment_prop", "capture_after", "capture_done"] },
        },
        { instanceEnv: { ATTACH_SEC: secret } },
      )

      const allowedKeys = new Set(["type", "id", "path", "name", "mimeType", "size", "width", "height", "description"])

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const rest = yield* stateAtRest(thread.id)
        const restInjected = yield* Effect.promise(() =>
          rest.injectMessage({ role: "user", content: "injected-at-rest" }),
        )
        expect(restInjected.attachments).toHaveLength(1)
        expect(Object.keys(restInjected.attachments?.[0] ?? {}).every((key) => allowedKeys.has(key))).toBe(true)

        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        const restAfter = yield* stateAtRest(thread.id)
        yield* Effect.promise(() =>
          restAfter.queueMessage({
            role: "user",
            content: "queued-with-attachment",
            attachments: [makeRef("queued-ref", "queuedExtra")],
          }),
        )
        yield* (yield* ThreadSupervisor).settled(thread.id)

        const stored = (yield* storedMessages(thread.id)).messages
        const allAttachments = [
          ...stored.flatMap((m) => m.attachments ?? []),
          ...afterMessages.flatMap((m) => m.attachments ?? []),
          ...doneResults.flatMap((r) => (r.attachments ?? []) as Array<AttachmentRef>),
        ]
        expect(allAttachments.length).toBeGreaterThanOrEqual(5)
        for (const att of allAttachments) {
          expect(
            Object.keys(att).every((key) => allowedKeys.has(key)),
            JSON.stringify(att),
          ).toBe(true)
          expect(att.name).toBe("doc-[redacted].png")
          expect(att.description).toBe("desc [redacted]")
        }
        expect(holding([stored, afterMessages, doneResults, provider.requests], secret)).toEqual([])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "§6.3 #4: at-rest injectMessage vetoes a custom ID holding a secret learned directly or by a later before_create_message hook without leaking it",
    () => {
      const secret = "rest-id-secret-7744"
      const logs: Array<string> = []
      const hooks = [
        defineHook({
          hook: "before_create_message",
          id: "pick_secret_id",
          execute: async (_state, message) => ({ ...message, id: secret }),
        }),
        defineHook({
          hook: "before_create_message",
          id: "learn_late_secret",
          execute: async (state, message) => {
            await state.instanceEnv?.("REST_ID_SEC")
            return message
          },
        }),
      ]
      const live = makeLayer(
        {
          provider: new ScriptedProvider([]),
          hooks,
          agent: { hooks: ["pick_secret_id", "learn_late_secret"] },
        },
        { instanceEnv: { REST_ID_SEC: secret }, logs },
      )
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const rest = yield* stateAtRest(thread.id)
        const rejection = yield* Effect.promise(() =>
          rest.injectMessage({ role: "user", content: "note" }).then(
            () => "resolved",
            (error: Error & { _tag?: string }) => `${error._tag ?? error.name}: ${error.message}`,
          ),
        )
        expect(rejection).toContain("HookFailed")
        expect(rejection).not.toContain(secret)
        expect(logs.join("\n")).not.toContain(secret)
        expect((yield* storedMessages(thread.id)).messages).toHaveLength(0)
      }).pipe(Effect.provide(live))
    },
  )
})
