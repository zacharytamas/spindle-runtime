/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import {
  defineHook,
  defineModel,
  definePrompt,
  defineProvider,
  defineTool,
  ProviderError,
  providerEnv,
} from "@standardagents/spec"
import type {
  LLMMessage,
  LLMProviderInterface,
  ProviderRequest,
  ProviderStreamChunk,
  ThreadState,
  ToolResult,
} from "@standardagents/spec"
import { ConfigProvider, Duration, Effect, Fiber, Layer } from "effect"
import { SqlError, UnknownError } from "effect/sql/SqlError"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { attempt, gate, holding, ok, project, sleep } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { MaxPromptDepth } from "#runtime/execution/prompt-tool.ts"
import type { ExecutionEvent } from "#runtime/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { MessageStore } from "#runtime/store/MessageStore.ts"
import { ThreadNotFound } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const makeLayer = (
  setup: Setup,
  options: {
    readonly instanceEnv?: Readonly<Record<string, string>>
    readonly toolTimeout?: (name: string) => Duration.Duration | undefined
    readonly observe?: (event: ExecutionEvent) => Effect.Effect<void>
    readonly stores?: typeof inMemory
    readonly stepCap?: number
  } = {},
) =>
  Layer.mergeAll(
    registryOf(project(setup)),
    Layer.provideMerge(
      supervisorLayer({
        ...(options.observe && { observe: options.observe }),
        ...(options.toolTimeout ? { toolTimeout: options.toolTimeout } : {}),
        ...(options.stepCap === undefined ? {} : { stepCap: options.stepCap }),
      }),
      options.stores ?? inMemory,
    ),
  ).pipe(Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.instanceEnv ?? {}))))

const waitForOrSettled = <A, E>(entered: ReturnType<typeof gate>, fiber: Fiber.Fiber<A, E>, label: string) =>
  Effect.raceFirst(
    Effect.as(
      Effect.promise(() => entered.opened),
      true as const,
    ),
    Effect.as(Fiber.await(fiber), false as const),
  ).pipe(
    Effect.tap((reached) =>
      Effect.sync(() => {
        expect(reached, `Execution settled before reaching ${label}`).toBe(true)
      }),
    ),
    Effect.asVoid,
  )

const stallingStreamProvider = (
  onStart: (signal: AbortSignal | undefined, request: ProviderRequest) => void,
  initialChunks: readonly ProviderStreamChunk[] = [],
): LLMProviderInterface => {
  const scripted = new ScriptedProvider([])
  return {
    ...scripted,
    generate: scripted.generate.bind(scripted),
    stream: async (request) => {
      onStart(request.signal, request)
      return (async function* (): AsyncGenerator<ProviderStreamChunk> {
        for (const chunk of initialChunks) {
          yield chunk
        }
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) {
            resolve()
          } else {
            request.signal?.addEventListener("abort", () => resolve(), { once: true })
          }
        })
        throw new Error("aborted")
      })()
    },
  }
}

describe("Prompt tool budgets, secrets, final check, deadlines, and missing-caller refusal (M2b-3)", () => {
  it.effect("a cooperative stop in a nested prompt skips the outer success branch", () => {
    const successes: string[] = []
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "sub", name: "child", arguments: {} }] },
      { toolCalls: [{ id: "stop", name: "halt", arguments: {} }] },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "stop")
      expect(delivery.outcome?.reason).toBe("state_stop_session")
      expect(successes).not.toContain("sub")
      const rows = (yield* storedMessages(thread.id)).messages
      expect(rows.find((m) => m.tool_call_id === "sub")).toMatchObject({
        tool_status: "error",
        content: "Prompt tool child was stopped before it finished.",
      })
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["child"], hooks: ["watch_success"] },
          hooks: [
            defineHook({
              hook: "after_tool_call_success",
              id: "watch_success",
              execute: async (_state, call, result) => {
                successes.push(call.id)
                return result
              },
            }),
          ],
          prompts: [
            definePrompt({
              name: "child",
              toolDescription: "run child",
              model: "scripted",
              prompt: "stop",
              tools: ["halt"],
            }),
          ],
          tools: {
            halt: defineTool({
              description: "stop",
              execute: async (state: ThreadState) => {
                await state.stopSession()
                return ok("stopping")
              },
            }),
          },
        }),
      ),
    )
  })

  for (const target of ["child", "wrapper"]) {
    it.effect(`nested persistence failure escapes a ${target} call`, () => {
      let continued = false
      const failures: string[] = []
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "sub", name: target, arguments: {} }] },
        { text: "inner answer" },
        { text: "incorrect recovery" },
      ])
      const stores = Layer.effect(
        MessageStore,
        MessageStore.use((store) =>
          Effect.succeed({
            ...store,
            insertMessage: (...args: Parameters<typeof store.insertMessage>) =>
              args[1].depth === 1
                ? Effect.fail(
                    target === "child"
                      ? new ThreadNotFound({ threadId: args[0] })
                      : new SqlError({ reason: new UnknownError({ cause: "synthetic nested insert failure" }) }),
                  )
                : store.insertMessage(...args),
          }),
        ),
      ).pipe(Layer.provideMerge(inMemory))
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "fail")
        expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error" })
        expect(continued).toBe(false)
        expect(failures).toStrictEqual([])
        expect(provider.requests).toHaveLength(2)
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider,
              tools: {
                wrapper: defineTool({
                  description: "invoke a nested prompt",
                  execute: async (state: ThreadState) => {
                    try {
                      await state.invokeTool("child", {})
                      continued = true
                    } catch {
                      return ok("caught")
                    }
                    return ok("continued")
                  },
                }),
              },
              prompt: { tools: [target], hooks: ["watch_failure"] },
              hooks: [
                defineHook({
                  hook: "after_tool_call_failure",
                  id: "watch_failure",
                  execute: async (_state, call, result) => {
                    failures.push(call.id)
                    return result
                  },
                }),
              ],
              prompts: [
                definePrompt({ name: "child", toolDescription: "run child", model: "scripted", prompt: "answer" }),
              ],
            },
            { stores },
          ),
        ),
      )
    })
  }

  it.effect("termination at the store rejects an in-flight direct prompt before the control poll", () => {
    const entered = gate()
    const release = gate()
    const returned = gate()
    let invocation: string | undefined
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "parent", name: "wrapper", arguments: {} }] },
      async () => {
        entered.release()
        await release.opened
        return { text: "late response" }
      },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "start"))
      yield* waitForOrSettled(entered, sent, "nested provider")
      yield* (yield* RunStore).terminate(thread.id, { kind: "external" })
      release.release()
      yield* Effect.promise(() => returned.opened)
      expect(invocation).toBe("FlowEnded")
      expect((yield* Fiber.join(sent)).outcome?.reason).toBe("aborted")
      const rows = (yield* storedMessages(thread.id)).messages
      expect(rows.some((m) => m.content === "late response")).toBe(false)
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["wrapper"] },
          prompts: [definePrompt({ name: "child", toolDescription: "answer", model: "scripted", prompt: "answer" })],
          tools: {
            wrapper: defineTool({
              description: "invoke child",
              execute: async (state: ThreadState) => {
                invocation = await attempt(() => state.invokeTool("child", {}))
                returned.release()
                return ok("caught")
              },
            }),
          },
        }),
      ),
    )
  })

  for (const entry of ["exposed", "invoked", "queued"] as const) {
    it.effect(`an ${entry} prompt preserves a declared public agent default across requests`, () => {
      const host = "https://public.example.com"
      const childDefault = "private-child-host"
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "sub", name: entry === "exposed" ? "child" : "wrapper", arguments: {} }] },
        { text: childDefault },
        { text: "finished" },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        yield* sendMessage(thread.id, host)
        expect(provider.requests).toHaveLength(3)
        for (const index of [0, 2]) {
          expect(provider.requests[index]?.messages[0]?.content).toBe(host)
        }
        expect(holding(provider.requests, childDefault)).toStrictEqual([])
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            agent: { env: { HOST: host } },
            prompt: {
              tools: [entry === "exposed" ? "child" : "wrapper"],
              variables: [{ name: "HOST", type: "text", required: false, description: "Public URL" }],
              prompt: [{ type: "env", property: "HOST" }],
            },
            tools: {
              wrapper: defineTool({
                description: "run child",
                execute: async (state: ThreadState) => {
                  if (entry === "invoked") {
                    return state.invokeTool("child", {})
                  }
                  state.queueTool("child", {})
                  return ok("queued")
                },
              }),
            },
            prompts: [
              definePrompt({
                name: "child",
                model: "scripted",
                toolDescription: "run child",
                prompt: childDefault,
                env: { HOST: childDefault },
              }),
            ],
          }),
        ),
      )
    })
  }

  it.effect("a public declaration cannot downgrade another prompt's private default", () => {
    const outerSecret = "private-outer-default"
    const childSecret = "private-child-default"
    const provider = new ScriptedProvider([
      { toolCalls: [{ id: "sub", name: "child", arguments: {} }] },
      { text: childSecret },
      { text: "finished" },
    ])
    const publicVariable = (name: string) => ({ name, type: "text" as const, required: false, description: name })
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      yield* sendMessage(thread.id, outerSecret)
      expect(provider.requests).toHaveLength(3)
      expect(holding(provider.requests, outerSecret)).toStrictEqual([])
      expect(holding(provider.requests, childSecret)).toStrictEqual([])
      const rows = (yield* storedMessages(thread.id)).messages
      expect(rows.find((row) => row.tool_call_id === "sub")?.content).toBe("[redacted]")
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: { tools: ["child"], env: { OUTER: outerSecret }, variables: [publicVariable("CHILD")] },
          prompts: [
            definePrompt({
              name: "child",
              toolDescription: "run child",
              model: "scripted",
              prompt: childSecret,
              env: { CHILD: childSecret },
              variables: [publicVariable("OUTER")],
            }),
          ],
        }),
      ),
    )
  })

  it.effect(
    "a queued prompt that failed to load closes its synthetic call and the next prompt redacts its own default",
    () => {
      const sensitive = "queued-private-default"
      const env: Record<string, string> = {}
      let breakPrompt: () => void
      const provider = new ScriptedProvider([
        { toolCalls: [{ id: "schedule", name: "schedule", arguments: {} }] },
        { text: "queued answer" },
        { text: "finished" },
      ])
      return Effect.gen(function* () {
        const registry = yield* Registry
        const broken = registry.definitions.find((definition) => definition.name === "broken")
        if (!broken) {
          throw new Error("missing fixture")
        }
        breakPrompt = () => {
          Reflect.deleteProperty(broken, "value")
        }
        const thread = yield* createThread("assistant")
        expect((yield* sendMessage(thread.id, "go")).outcome?.reason).toBe("stop_on_response")
        const rows = (yield* storedMessages(thread.id)).messages
        expect(rows.find((m) => m.name === "broken" && m.role === "tool")).toMatchObject({
          tool_status: "error",
          content: expect.stringContaining("no longer defined"),
        })
        const queued = rows.filter((m) => m.metadata?.queued)
        expect(queued).toHaveLength(2)
        expect(queued[1]?.tool_calls).toContain("[redacted]")
        expect(holding(queued, sensitive)).toStrictEqual([])
        expect(rows.find((m) => m.name === "private_prompt" && m.role === "tool")?.tool_status).toBe("success")
      }).pipe(
        Effect.provide(
          makeLayer({
            provider,
            prompt: { tools: ["schedule"] },
            prompts: [
              definePrompt({ name: "broken", model: "scripted", toolDescription: "broken", prompt: "broken" }),
              definePrompt({
                name: "private_prompt",
                model: "scripted",
                toolDescription: "answer",
                prompt: "answer",
                env,
              }),
            ],
            tools: {
              schedule: defineTool({
                description: "enqueue prompts",
                execute: async (state: ThreadState) => {
                  state.queueTool("broken", {})
                  state.queueTool("private_prompt", { copied: sensitive })
                  env.TOKEN = sensitive
                  breakPrompt()
                  return ok("scheduled")
                },
              }),
            },
          }),
        ),
      )
    },
  )

  it.effect("MaxPromptDepth zero refuses the first child before dispatch", () => {
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "child", name: "assistant", arguments: {} }] },
      { text: "outer finished" },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "go")
      expect(delivery.outcome?.reason).toBe("stop_on_response")
      const rows = (yield* storedMessages(thread.id)).messages
      expect(rows.find((row) => row.tool_call_id === "child")).toMatchObject({
        depth: 0,
        tool_status: "error",
        content: expect.stringContaining("limit of 0"),
      })
      expect(rows.every((row) => row.depth === 0)).toBe(true)
    }).pipe(
      Effect.provide(makeLayer({ provider: outer, prompt: { tools: ["assistant"] } })),
      Effect.provideService(MaxPromptDepth, 0),
    )
  })

  it.effect("timeout closes exactly its own call group before the sibling or outer run settles", () => {
    const slow = gate()
    const startSibling = gate()
    const sibling = gate()
    const finishSibling = gate()
    const finishSlow = gate()
    const done: [string, string][] = []
    const sub = new ScriptedProvider([
      {
        toolCalls: [
          { id: "completed", name: "ok", arguments: {} },
          { id: "shared", name: "slow", arguments: {} },
          { id: "unstarted", name: "ok", arguments: {} },
        ],
      },
      { toolCalls: [{ id: "shared", name: "sibling", arguments: {} }] },
      { text: "sibling finished" },
    ])
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "outer", name: "both", arguments: {} }] },
      { text: "finished" },
    ])
    const waiting = (entered: ReturnType<typeof gate>, leave: ReturnType<typeof gate>) =>
      defineTool({
        description: "wait",
        execute: async () => {
          entered.release()
          await leave.opened
          return ok("finished")
        },
      })
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
      yield* waitForOrSettled(slow, sent, "slow invocation")
      yield* TestClock.adjust("30 millis")
      startSibling.release()
      yield* waitForOrSettled(sibling, sent, "sibling invocation")
      yield* TestClock.adjust("20 millis")
      const rows = (yield* storedMessages(thread.id)).messages
      const results = rows.filter((m) => m.depth === 1 && m.role === "tool")
      expect(results.map((m) => [m.tool_call_id, m.tool_status])).toStrictEqual([
        ["completed", "success"],
        ["shared", "error"],
        ["unstarted", "error"],
      ])
      expect(results.slice(1).every((m) => m.content?.includes("timed out"))).toBe(true)
      expect(done).toStrictEqual([
        ["completed", "success"],
        ["shared", "error"],
        ["unstarted", "error"],
      ])
      finishSibling.release()
      finishSlow.release()
      expect((yield* Fiber.join(sent)).outcome?.reason).toBe("stop_on_response")
      expect(done.slice(3)).toStrictEqual([["shared", "success"]])
      expect(
        (yield* storedMessages(thread.id)).messages.filter((m) => m.depth === 1 && m.role === "tool"),
      ).toHaveLength(4)
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          startSibling.release()
          finishSibling.release()
          finishSlow.release()
        }),
      ),
      Effect.provide(
        makeLayer(
          {
            provider: outer,
            prompt: { tools: ["both"] },
            models: [defineModel({ name: "worker_model", model: "worker", provider: sub.factory })],
            prompts: [
              definePrompt({
                name: "worker",
                toolDescription: "work",
                model: "worker_model",
                prompt: "work",
                hooks: ["observe_done"],
                tools: ["ok", "slow", "sibling"],
              }),
            ],
            hooks: [
              defineHook({
                id: "observe_done",
                hook: "tool_call_done",
                execute: async (_state, call, result) => {
                  done.push([call.id, result.status])
                },
              }),
            ],
            tools: {
              ok: defineTool({ description: "ok", execute: async () => ok("completed") }),
              slow: waiting(slow, finishSlow),
              sibling: waiting(sibling, finishSibling),
              both: defineTool({
                description: "invoke siblings",
                execute: async (state: ThreadState) => {
                  const first = state.invokeTool("worker", {})
                  await startSibling.opened
                  const [, second] = await Promise.all([first, state.invokeTool("worker", {})])
                  return second
                },
              }),
            },
          },
          { toolTimeout: (name) => (name === "worker" ? Duration.millis(50) : undefined) },
        ),
      ),
    )
  })

  it.effect("a nested provider handle passes the prompt deadline to a write hook and an invoked tool", () => {
    const hookEntered = gate()
    const toolEntered = gate()
    const release = gate()
    let write: Promise<string> | undefined
    let invoked: Promise<ToolResult> | undefined
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "child", name: "worker", arguments: {} }] },
      { text: "finish" },
    ])
    const inner = stallingStreamProvider(() => {})
    const provider = defineProvider({
      name: "captured",
      baseProvider: () => inner,
      createFetch: ({ state }) => {
        if (!state) {
          throw new Error("missing provider state")
        }
        write = attempt(() => state.injectMessage({ role: "user", content: "write under deadline" }))
        invoked = state.invokeTool("slow_tool", {})
        return globalThis.fetch
      },
    })
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "start"))
      yield* waitForOrSettled(hookEntered, sent, "write hook")
      yield* waitForOrSettled(toolEntered, sent, "invoked tool")
      yield* TestClock.adjust("50 millis")
      expect((yield* Fiber.join(sent)).outcome?.reason).toBe("stop_on_response")
      expect(yield* Effect.promise(() => Promise.resolve(write))).toBe("HandleExpired")
      expect(yield* Effect.promise(() => Promise.resolve(invoked))).toMatchObject({
        status: "error",
        error: expect.stringContaining("inherited deadline"),
      })
      expect((yield* storedMessages(thread.id)).messages.some((m) => m.content === "write under deadline")).toBe(false)
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(
        makeLayer(
          {
            provider: outer,
            prompt: { tools: ["worker"] },
            prompts: [
              definePrompt({
                name: "worker",
                model: "worker_model",
                toolDescription: "answer",
                prompt: "answer",
                hooks: ["hold_write"],
              }),
            ],
            models: [defineModel({ name: "worker_model", provider, model: "inner" })],
            hooks: [
              defineHook({
                id: "hold_write",
                hook: "before_create_message",
                execute: async (_state, message) => {
                  if (message.content === "write under deadline") {
                    hookEntered.release()
                    await release.opened
                  }
                  return message
                },
              }),
            ],
            tools: {
              slow_tool: defineTool({
                description: "wait",
                execute: async () => {
                  toolEntered.release()
                  await release.opened
                  return ok("late")
                },
              }),
            },
          },
          { toolTimeout: (name) => (name === "worker" ? Duration.millis(50) : undefined) },
        ),
      ),
    )
  })

  it.effect("concurrent direct prompt calls share the last model step", () => {
    const observed: string[] = []
    const metadata = gate()
    let providerState: ThreadState | undefined
    let retained: string | undefined
    const child = new ScriptedProvider([{ text: "child answered" }], {
      getResponseMetadata: async () => {
        await metadata.opened
        return { source: "worker" }
      },
    })
    const outer = new ScriptedProvider([{ toolCalls: [{ id: "parallel", name: "both", arguments: {} }] }])
    const results: ToolResult[] = []
    const live = makeLayer(
      {
        provider: outer,
        models: [
          defineModel({
            name: "child_model",
            model: "nested",
            provider: defineProvider({
              name: "worker_provider",
              baseProvider: child.factory,
              createFetch: ({ state }) => {
                providerState = state
                return globalThis.fetch
              },
            }),
          }),
        ],
        prompts: [definePrompt({ name: "worker", toolDescription: "answers", model: "child_model", prompt: "answer" })],
        prompt: { tools: ["both", { name: "worker", initUserMessageProperty: "note" }] },
        tools: {
          both: defineTool({
            description: "starts two prompt calls",
            execute: async (state: ThreadState) => {
              results.push(
                ...(await Promise.all([
                  state.invokeTool("worker", { note: "initial" }),
                  state.invokeTool("worker", { note: "initial" }),
                ])),
              )
              retained = await attempt(() => providerState?.getMessages())
              metadata.release()
              return ok("done")
            },
          }),
        },
      },
      {
        stepCap: 2,
        observe: (event) =>
          Effect.sync(() => {
            if (event.type === "message") {
              observed.push(event.message.id)
            }
          }),
      },
    )
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "go")
      expect(delivery.outcome).toMatchObject({ status: "idle", reason: "max_total_steps", steps: 2 })
      const rows = (yield* storedMessages(thread.id)).messages
      const init = rows.filter((row) => row.depth === 1 && row.role === "user")
      expect(init).toHaveLength(1)
      expect(init[0]).toMatchObject({ content: "initial", attachments: null })
      expect(observed.filter((id) => id === init[0]?.id)).toHaveLength(1)
      expect(retained).toBe("HandleExpired")
      expect(child.requests).toHaveLength(1)
      expect(delivery.outcome?.modelCalls.at(-1)?.metadata).toStrictEqual({ source: "worker" })
      expect(results.find((result) => result.status === "success")?.result).toBe("child answered")
      expect(results.find((result) => result.status === "error")?.error).toContain("step limit")
    }).pipe(Effect.provide(live))
  })

  it.effect(
    "MaxPromptDepth (default 8) bounds direct recursion, mutual recursion, and mixed function-tool invokeTool chains without crashing outer execution",
    () => {
      let directDepthCalls = 0
      const directRecurProvider = new ScriptedProvider(
        Array.from({ length: 16 }, () => (request) => {
          const hasToolResult = request.messages.some((m) => m.role === "tool")
          if (!hasToolResult) {
            directDepthCalls += 1
            return { toolCalls: [{ id: `rec_${directDepthCalls}`, name: "recur", arguments: { n: directDepthCalls } }] }
          }
          const errTool = request.messages.find((m) => m.role === "tool")
          let summary = "unwound"
          if (errTool?.role === "tool" && typeof errTool.content !== "string" && !Array.isArray(errTool.content)) {
            summary = errTool.content.type === "error" ? `capped:${errTool.content.error}` : errTool.content.text
          } else if (typeof errTool?.content === "string") {
            summary = errTool.content
          }
          return { text: summary }
        }),
      )
      const directOuterProvider = new ScriptedProvider([
        { toolCalls: [{ id: "start_rec", name: "recur", arguments: { n: 1 } }] },
        { text: "outer survived direct recursion" },
      ])

      const directLive = makeLayer({
        provider: directOuterProvider,
        models: [defineModel({ name: "recur_model", provider: directRecurProvider.factory, model: "recur-v1" })],
        prompt: { tools: ["recur"] },
        prompts: [
          definePrompt({
            name: "recur",
            toolDescription: "Calls itself recursively",
            model: "recur_model",
            prompt: "Recurse.",
            requiredSchema: z.object({ n: z.number() }),
            tools: ["recur"],
          }),
        ],
      })

      let mutualCalls = 0
      const mutualProvider = new ScriptedProvider(
        Array.from({ length: 16 }, () => (request) => {
          const hasToolResult = request.messages.some((m) => m.role === "tool")
          if (!hasToolResult) {
            mutualCalls += 1
            const nextTool = mutualCalls % 2 === 1 ? "pong" : "hop_to_ping"
            return { toolCalls: [{ id: `mut_${mutualCalls}`, name: nextTool, arguments: {} }] }
          }
          return { text: `unwind-${mutualCalls}` }
        }),
      )
      const mutualOuterProvider = new ScriptedProvider([
        { toolCalls: [{ id: "start_mut", name: "ping", arguments: {} }] },
        { text: "outer survived mutual recursion" },
      ])

      const mutualLive = makeLayer({
        provider: mutualOuterProvider,
        models: [defineModel({ name: "mutual_model", provider: mutualProvider.factory, model: "mutual-v1" })],
        tools: {
          hop_to_ping: defineTool({
            description: "Invokes ping via invokeTool",
            uses: ["ping"],
            execute: async (state: ThreadState) => state.invokeTool("ping", {}),
          }),
        },
        prompt: { tools: ["ping"] },
        prompts: [
          definePrompt({
            name: "ping",
            toolDescription: "Calls pong",
            model: "mutual_model",
            prompt: "Ping.",
            tools: ["pong"],
          }),
          definePrompt({
            name: "pong",
            toolDescription: "Calls hop_to_ping",
            model: "mutual_model",
            prompt: "Pong.",
            tools: ["hop_to_ping"],
          }),
        ],
      })

      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "recurse")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(directDepthCalls).toBe(8)

          const stored = (yield* storedMessages(thread.id)).messages
          const maxStoredDepth = Math.max(...stored.map((m) => m.depth ?? 0))
          expect(maxStoredDepth).toBe(8)
          expect(stored.some((m) => (m.depth ?? 0) >= 9)).toBe(false)

          const depth8ToolErr = stored.find((m) => m.depth === 8 && m.role === "tool" && m.tool_status === "error")
          expect(depth8ToolErr).toBeDefined()
          expect(depth8ToolErr?.content ?? "").toMatch(/depth|recursion|limit/iu)
        }).pipe(Effect.provide(directLive))

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "mutual")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(mutualCalls).toBe(8)

          const stored = (yield* storedMessages(thread.id)).messages
          expect(Math.max(...stored.map((m) => m.depth ?? 0))).toBe(8)
          expect(stored.some((m) => (m.depth ?? 0) >= 9)).toBe(false)
          const depth8Err = stored.find((m) => m.depth === 8 && m.role === "tool" && m.tool_status === "error")
          expect(depth8Err).toBeDefined()
          expect(depth8Err?.content ?? "").toMatch(/depth|recursion|limit/iu)
        }).pipe(Effect.provide(mutualLive))
      })
    },
  )

  it.effect(
    "shared stepCap bounds combined outer and inner model steps, external abort cancels inner model stream, and inner failures return error ToolResults without crashing the outer loop",
    () => {
      const capSubProvider = new ScriptedProvider([
        { toolCalls: [{ id: "s1", name: "noop", arguments: {} }] },
        { toolCalls: [{ id: "s2", name: "noop", arguments: {} }] },
        { toolCalls: [{ id: "s3", name: "noop", arguments: {} }] },
        { text: "should not reach" },
      ])
      const capOuterProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_cap", name: "loopy_sub", arguments: {} }] },
        { text: "outer after cap" },
      ])

      const capLive = makeLayer(
        {
          provider: capOuterProvider,
          models: [defineModel({ name: "cap_model", provider: capSubProvider.factory, model: "cap-v1" })],
          tools: { noop: defineTool({ description: "Noop", execute: async () => ok("ok") }) },
          prompt: { tools: ["loopy_sub"] },
          prompts: [
            definePrompt({
              name: "loopy_sub",
              toolDescription: "Takes many inner steps",
              model: "cap_model",
              prompt: "Loop.",
              tools: ["noop"],
            }),
          ],
        },
        { stepCap: 3 },
      )

      const abortEntered = gate()
      let innerAbortSignal: AbortSignal | undefined
      const abortSubProvider = stallingStreamProvider((signal) => {
        innerAbortSignal = signal
        abortEntered.release()
      })
      const abortOuterProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_abort", name: "stall_sub", arguments: {} }] },
      ])
      const abortLive = makeLayer({
        provider: abortOuterProvider,
        models: [defineModel({ name: "abort_model", provider: () => abortSubProvider, model: "abort-v1" })],
        prompt: { tools: ["stall_sub"] },
        prompts: [
          definePrompt({
            name: "stall_sub",
            toolDescription: "Stalls inner stream",
            model: "abort_model",
            prompt: "Stall.",
          }),
        ],
      })

      const leakedSecret = "inner-provider-secret-7766"
      const failAuthProvider = new ScriptedProvider([
        { reject: new ProviderError(`auth failed for ${leakedSecret}`, "auth_error", 401) },
      ])
      const emptyRequiredProvider = new ScriptedProvider([
        { text: "no tool call 1" },
        { text: "no tool call 2" },
        { text: "no tool call 3" },
      ])
      const unusedProvider = new ScriptedProvider([])
      const resilientOuterProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_auth", name: "auth_fail_sub", arguments: {} },
            { id: "c_req_choice", name: "required_choice_sub", arguments: {} },
            { id: "c_missing_var", name: "missing_var_sub", arguments: {} },
            { id: "c_cycle", name: "cycle_a_sub", arguments: {} },
          ],
        },
        { text: "outer survived all inner failures" },
      ])

      const resilientLive = makeLayer(
        {
          provider: resilientOuterProvider,
          models: [
            defineModel({ name: "auth_model", provider: failAuthProvider.factory, model: "auth-v1" }),
            defineModel({ name: "req_model", provider: emptyRequiredProvider.factory, model: "req-v1" }),
            defineModel({ name: "unused_model", provider: unusedProvider.factory, model: "unused-v1" }),
          ],
          tools: { helper: defineTool({ description: "Helper", execute: async () => ok("ok") }) },
          prompt: {
            tools: ["auth_fail_sub", "required_choice_sub", "missing_var_sub", "cycle_a_sub"],
          },
          prompts: [
            definePrompt({
              name: "auth_fail_sub",
              toolDescription: "Provider fails with authentication error",
              model: "auth_model",
              prompt: "Auth fail.",
              variables: [{ name: "AUTH_SEC", type: "secret", required: false, description: "Secret" }],
            }),
            definePrompt({
              name: "required_choice_sub",
              toolDescription: "Violates toolChoice required",
              model: "req_model",
              prompt: "Must call tool.",
              toolChoice: "required",
              tools: ["helper"],
            }),
            definePrompt({
              name: "missing_var_sub",
              toolDescription: "Missing required variable",
              model: "unused_model",
              prompt: "Needs var.",
              variables: [{ name: "MISSING_REQ_VAR", type: "text", required: true, description: "Required" }],
            }),
            definePrompt({
              name: "cycle_a_sub",
              toolDescription: "Circular include A",
              model: "unused_model",
              prompt: [{ type: "include", prompt: "cycle_b_sub" }],
            }),
            definePrompt({
              name: "cycle_b_sub",
              toolDescription: "Circular include B",
              model: "unused_model",
              prompt: [{ type: "include", prompt: "cycle_a_sub" }],
            }),
          ],
        },
        { instanceEnv: { AUTH_SEC: leakedSecret } },
      )

      return Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "cap")
          expect(delivery.outcome?.status).toBe("idle")
          expect(capOuterProvider.requests.length + capSubProvider.requests.length).toBe(3)
          expect(delivery.outcome?.steps).toBe(3)
        }).pipe(Effect.provide(capLive))

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "abort"))
          yield* waitForOrSettled(abortEntered, sent, "inner stall stream")
          const supervisor = yield* ThreadSupervisor
          yield* supervisor.abort(thread.id)
          const delivery = yield* Fiber.join(sent)
          expect(innerAbortSignal?.aborted).toBe(true)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "aborted_by_user" })
        }).pipe(Effect.provide(abortLive))

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "resilience")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(unusedProvider.requests).toHaveLength(0)

          const stored = (yield* storedMessages(thread.id)).messages
          for (const id of ["c_auth", "c_req_choice", "c_missing_var", "c_cycle"]) {
            const row = stored.find((m) => m.role === "tool" && m.tool_call_id === id)
            expect(row, `expected error tool result for ${id}`).toMatchObject({ tool_status: "error", depth: 0 })
            expect(holding(row, leakedSecret)).toStrictEqual([])
          }
          expect(holding(resilientOuterProvider.requests, leakedSecret)).toStrictEqual([])
        }).pipe(Effect.provide(resilientLive))
      })
    },
  )

  it.effect(
    "secrets.md §1.4 rule 19, rule 22 & §6.5 rule 4: nested prompt registers secret declarations, upgrades thread_env classification, learns provider config secrets, shares Secrets bidirectionally, and refuses secret/instance { type: 'env' } interpolation",
    () => {
      const threadDeclaredSecret = "sub-thread-secret-1111"
      const defaultSecret = "sub-default-secret-2222"
      const innerRuntimeSecret = "inner-runtime-secret-3333"
      const providerSecret = "sub-provider-secret-4444"
      const shortSecret = "short07"
      const instanceTextVal = "instance-text-secret-5555"

      const subProvider = new ScriptedProvider([
        { toolCalls: [{ id: "sec_inner_call", name: "inner_secret_tool", arguments: {} }] },
        {
          text: `echo ${threadDeclaredSecret} ${defaultSecret} ${innerRuntimeSecret} ${providerSecret}`,
        },
      ])
      const subFactory = defineProvider({
        name: "sub_secret_provider",
        baseProvider: subProvider.factory,
        config: {
          apiKey: providerEnv("SUB_PROVIDER_KEY"),
        },
      })

      const refusedProvider = new ScriptedProvider([])
      const outerProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_run_sub", name: "run_dynamic_sub", arguments: {} },
            { id: "c_short_env", name: "short_secret_env_sub", arguments: {} },
            { id: "c_inst_env", name: "instance_env_sub", arguments: {} },
          ],
        },
        { toolCalls: [{ id: "c_verify_outer", name: "verify_outer_learned", arguments: {} }] },
        { text: "secrets done" },
      ])

      const checks: Record<string, unknown> = {}
      const tools = {
        run_dynamic_sub: defineTool({
          description: "Invokes secret_sub which is not offered in outer prompt.tools",
          execute: async (state: ThreadState) => {
            await state.setEnv("SUB_DECLARED", threadDeclaredSecret, { type: "text" })
            checks.envTypeBeforeSub = await state.envType("SUB_DECLARED")
            const result = await state.invokeTool("secret_sub", {})
            checks.invokeResult = result
            return result
          },
        }),
        inner_secret_tool: defineTool({
          description: "Checks upgraded envType and writes a new runtime secret",
          execute: async (state: ThreadState) => {
            checks.envTypeInsideSub = await state.envType("SUB_DECLARED")
            await state.setEnv("INNER_ROTATED", innerRuntimeSecret)
            return ok(`tool ${threadDeclaredSecret} ${defaultSecret} ${innerRuntimeSecret} ${providerSecret}`)
          },
        }),
        verify_outer_learned: defineTool({
          description: "Verifies outer execution knows secrets learned inside nested prompt",
          execute: async (state: ThreadState) => {
            checks.outerQueueSecret = await attempt(() =>
              state.queueTool("verify_outer_learned", { leak: innerRuntimeSecret }),
            )
            return ok(`outer-echo ${innerRuntimeSecret} ${providerSecret}`)
          },
        }),
      }

      const live = makeLayer(
        {
          provider: outerProvider,
          models: [
            defineModel({ name: "secret_sub_model", provider: subFactory, model: "sec-sub-v1" }),
            defineModel({ name: "refused_env_model", provider: refusedProvider.factory, model: "refused-env-v1" }),
          ],
          tools,
          prompt: {
            tools: ["run_dynamic_sub", "short_secret_env_sub", "instance_env_sub", "verify_outer_learned"],
          },
          prompts: [
            definePrompt({
              name: "secret_sub",
              toolDescription: "Dynamically invoked sub-prompt with secret declarations",
              model: "secret_sub_model",
              prompt: "Handle secrets safely.",
              env: { SUB_DEFAULT_SEC: defaultSecret },
              variables: [
                { name: "SUB_DECLARED", type: "secret", required: true, description: "Upgraded thread secret" },
                { name: "SUB_DEFAULT_SEC", type: "secret", required: false, description: "Default secret" },
              ],
              tools: ["inner_secret_tool"],
            }),
            definePrompt({
              name: "short_secret_env_sub",
              toolDescription: "Refuses short secret interpolation",
              model: "refused_env_model",
              env: { SHORT_SEC: shortSecret },
              variables: [{ name: "SHORT_SEC", type: "secret", required: true, description: "Short secret" }],
              prompt: [
                { type: "text", content: "v=" },
                { type: "env", property: "SHORT_SEC" },
              ],
            }),
            definePrompt({
              name: "instance_env_sub",
              toolDescription: "Refuses instance-sourced text variable interpolation",
              model: "refused_env_model",
              variables: [{ name: "INST_TEXT", type: "text", required: true, description: "Instance text" }],
              prompt: [
                { type: "text", content: "v=" },
                { type: "env", property: "INST_TEXT" },
              ],
            }),
          ],
        },
        {
          instanceEnv: {
            SUB_PROVIDER_KEY: providerSecret,
            INST_TEXT: instanceTextVal,
          },
        },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "run secrets")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(refusedProvider.requests).toHaveLength(0)

        expect(checks.envTypeBeforeSub).toBe("text")
        expect(checks.envTypeInsideSub).toBe("secret")
        expect(checks.outerQueueSecret).toBe("SecretInArguments")

        const allSecrets = [threadDeclaredSecret, defaultSecret, innerRuntimeSecret, providerSecret]
        const stored = (yield* storedMessages(thread.id)).messages
        const outerSubResult = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_run_sub")
        const outerVerifyResult = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_verify_outer")
        const innerToolResult = stored.find((m) => m.role === "tool" && m.tool_call_id === "sec_inner_call")

        expect(outerSubResult?.tool_status).toBe("success")
        expect(outerVerifyResult?.tool_status).toBe("success")
        expect(innerToolResult?.tool_status).toBe("success")

        for (const s of allSecrets) {
          expect(holding(outerSubResult, s), `outer sub result leaked ${s}`).toStrictEqual([])
          expect(holding(innerToolResult, s), `inner tool result leaked ${s}`).toStrictEqual([])
          expect(holding(outerVerifyResult, s), `outer verify result leaked ${s}`).toStrictEqual([])
          expect(holding(outerProvider.requests, s), `outer provider request leaked ${s}`).toStrictEqual([])
        }

        expect(stored.find((m) => m.tool_call_id === "c_short_env")?.tool_status).toBe("error")
        expect(stored.find((m) => m.tool_call_id === "c_inst_env")?.tool_status).toBe("error")
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "secrets.md §3.5 rules 2 & 13: final check redacts all four roles on nested prompt requests and refuses broken nested tool groups with a redacted error ToolResult without calling the inner provider or failing the outer run",
    () => {
      const secret = "sk-nested-final-987654"
      const observedRequests: ProviderRequest[] = []
      const validSubProvider = new ScriptedProvider([{ text: "nested valid done" }])
      const brokenSubProvider = new ScriptedProvider([])
      const outerProvider = new ScriptedProvider([
        {
          toolCalls: [
            { id: "c_valid_sub", name: "redacted_sub", arguments: {} },
            { id: "c_broken_model", name: "broken_sub", arguments: {} },
            { id: "c_broken_invoke", name: "invoke_broken", arguments: {} },
          ],
        },
        { text: "outer continued after nested final check" },
      ])

      let invokedBrokenResult: ToolResult | undefined
      const hooks = [
        defineHook({
          hook: "after_system_message",
          id: "nested_sys_secret",
          execute: async (state, system) => `${system} sys=${await state.env("NESTED_SEC")}`,
        }),
        defineHook({
          hook: "prefilter_llm_history",
          id: "nested_all_roles_secret",
          execute: async (state, messages) => {
            const s = await state.env("NESTED_SEC")
            const extra: LLMMessage[] = [
              ...messages,
              { role: "user", content: `u=${s}` },
              {
                role: "assistant",
                content: `a=${s}`,
                tool_calls: [
                  {
                    id: s,
                    type: "function",
                    function: { name: s, arguments: JSON.stringify({ [s]: s }) },
                  },
                ],
              },
              { role: "tool", tool_call_id: s, name: s, content: `t=${s}` },
            ]
            return extra
          },
        }),
        defineHook({
          hook: "prefilter_llm_history",
          id: "nested_broken_group",
          execute: async (state) => {
            const s = await state.env("NESTED_SEC")
            return [
              { role: "user", content: `trigger=${s}` },
              {
                role: "assistant",
                content: null,
                tool_calls: [
                  { id: `unanswered-${s}`, type: "function", function: { name: "helper", arguments: "{}" } },
                ],
              },
            ]
          },
        }),
      ]

      const tools = {
        invoke_broken: defineTool({
          description: "Invokes broken_sub via invokeTool",
          execute: async (state: ThreadState) => {
            invokedBrokenResult = await state.invokeTool("broken_sub", {})
            return ok("captured")
          },
        }),
      }

      const live = makeLayer(
        {
          provider: outerProvider,
          models: [
            defineModel({ name: "valid_sub_model", provider: validSubProvider.factory, model: "valid-sub-v1" }),
            defineModel({ name: "broken_sub_model", provider: brokenSubProvider.factory, model: "broken-sub-v1" }),
          ],
          hooks,
          tools,
          prompt: {
            tools: ["redacted_sub", "broken_sub", "invoke_broken"],
          },
          prompts: [
            definePrompt({
              name: "redacted_sub",
              toolDescription: "Nested prompt exercising 4-role final check redaction",
              model: "valid_sub_model",
              prompt: "Nested base.",
              hooks: ["nested_sys_secret", "nested_all_roles_secret"],
              variables: [{ name: "NESTED_SEC", type: "secret", required: true, description: "Secret" }],
            }),
            definePrompt({
              name: "broken_sub",
              toolDescription: "Nested prompt whose prefilter hook breaks tool group",
              model: "broken_sub_model",
              prompt: "Broken nested base.",
              hooks: ["nested_broken_group"],
              variables: [{ name: "NESTED_SEC", type: "secret", required: true, description: "Secret" }],
            }),
          ],
        },
        { instanceEnv: { NESTED_SEC: secret } },
      )

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "check nested", {
          observe: (event: ExecutionEvent) =>
            Effect.sync(() => {
              if (event.type === "request") {
                const { signal, ...data } = event.request
                observedRequests.push({ ...structuredClone(data), ...(signal && { signal }) })
              }
            }),
        })
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        expect(brokenSubProvider.requests).toHaveLength(0)
        expect(observedRequests.some((req) => req.model === "broken-sub-v1")).toBe(false)

        const [validReq] = validSubProvider.requests
        const observedValid = observedRequests.find((req) => req.model === "valid-sub-v1")
        expect(validReq).toBeDefined()
        expect(observedValid).toBeDefined()
        for (const req of [validReq, observedValid]) {
          expect(req?.messages[0]).toStrictEqual({ role: "system", content: "Nested base. sys=[redacted]" })
          expect(req?.messages.find((m) => m.role === "user" && m.content === "u=[redacted]")).toBeDefined()
          const asst = req?.messages.find((m) => m.role === "assistant")
          expect(asst).toMatchObject({
            role: "assistant",
            content: "a=[redacted]",
            toolCalls: [{ id: secret, name: secret, arguments: { "[redacted]": "[redacted]" } }],
          })
          expect(req?.messages.find((m) => m.role === "tool")).toMatchObject({
            role: "tool",
            toolCallId: secret,
            toolName: secret,
            content: "t=[redacted]",
          })
        }

        const stored = (yield* storedMessages(thread.id)).messages
        const brokenRow = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_broken_model")
        expect(brokenRow).toMatchObject({ tool_status: "error", depth: 0 })
        expect(brokenRow?.content ?? "").toMatch(/missing tool result|Invalid model request/iu)
        expect(holding(brokenRow, secret)).toStrictEqual([])

        expect(invokedBrokenResult).toMatchObject({ status: "error" })
        expect(invokedBrokenResult?.error ?? "").toMatch(/missing tool result|Invalid model request/iu)
        expect(holding(invokedBrokenResult, secret)).toStrictEqual([])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "secrets.md §5.3 rule 6 & §6.2 rule 2: inherited monotonic deadline via TestClock aborts stalled inner model streams, expires active inner handles, abandons streamed calls via tool_call_done, and honors shorter own vs parent deadlines",
    () =>
      Effect.gen(function* () {
        const directEntered = gate()
        let directSignal: AbortSignal | undefined
        let cleanupRead = false
        const directDoneEvents: ToolResult[] = []
        const directStallProvider = stallingStreamProvider(
          (signal) => {
            directSignal = signal
            directEntered.release()
          },
          [{ type: "tool-call-start", id: "streamed_inner_1", name: "inner_noop" }],
        )
        const directOuterProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c_slow_sub", name: "slow_sub", arguments: {} }] },
          { text: "outer recovered after sub timeout" },
        ])
        const directHooks = [
          defineHook({
            hook: "tool_call_done",
            id: "watch_abandoned_stream",
            execute: async (_state, call, result) => {
              if (call.id === "streamed_inner_1") {
                directDoneEvents.push(result)
                await _state.getMessages()
                cleanupRead = true
                await new Promise<void>(() => {})
              }
            },
          }),
        ]

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitForOrSettled(directEntered, sent, "slow_sub stream")
          yield* TestClock.adjust("49 millis")
          expect(directSignal?.aborted).toBe(false)
          yield* TestClock.adjust("1 millis")
          const delivery = yield* Fiber.join(sent)
          expect(directSignal?.aborted).toBe(true)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          const stored = (yield* storedMessages(thread.id)).messages
          const outerErr = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_slow_sub")
          expect(outerErr).toMatchObject({ tool_status: "error", depth: 0 })
          expect(outerErr?.content ?? "").toMatch(/timed out/iu)
          expect(cleanupRead).toBe(true)
          expect(directDoneEvents).toHaveLength(1)
          expect(directDoneEvents[0]).toMatchObject({ status: "error" })
        }).pipe(
          Effect.provide(
            makeLayer(
              {
                provider: directOuterProvider,
                models: [
                  defineModel({ name: "slow_sub_model", provider: () => directStallProvider, model: "slow-v1" }),
                ],
                hooks: directHooks,
                tools: { inner_noop: defineTool({ description: "Noop", execute: async () => ok("ok") }) },
                prompt: { tools: ["slow_sub"] },
                prompts: [
                  definePrompt({
                    name: "slow_sub",
                    toolDescription: "Sub prompt that stalls mid-stream",
                    model: "slow_sub_model",
                    prompt: "Stall.",
                    hooks: ["watch_abandoned_stream"],
                    tools: ["inner_noop"],
                  }),
                ],
              },
              { toolTimeout: (name) => (name === "slow_sub" ? Duration.millis(50) : undefined) },
            ),
          ),
        )

        const parentEntered = gate()
        const parentContinue = gate()
        const innerToolEntered = gate()
        const innerToolLeave = gate()
        let innerToolState: ThreadState | undefined
        const inheritedSubProvider = new ScriptedProvider([
          { toolCalls: [{ id: "inh_inner_1", name: "inner_waiter", arguments: {} }] },
          { text: "should not reach" },
        ])
        const inheritedOuterProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c_bounded_parent", name: "bounded_parent", arguments: {} }] },
          { text: "outer done after inherited deadline" },
        ])

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "inherit"))
          yield* waitForOrSettled(parentEntered, sent, "bounded_parent entry")
          yield* TestClock.adjust("60 millis")
          parentContinue.release()
          yield* waitForOrSettled(innerToolEntered, sent, "inner_waiter inside inherited sub")
          yield* TestClock.adjust("39 millis")
          expect(
            yield* Effect.promise(() => innerToolState?.getValue("live-check") ?? Promise.resolve("missing")),
          ).toBeNull()
          yield* TestClock.adjust("1 millis")
          expect(yield* Effect.promise(() => attempt(() => innerToolState?.setValue("late-inner", true)))).toBe(
            "HandleExpired",
          )
          innerToolLeave.release()
          const delivery = yield* Fiber.join(sent)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          const stored = (yield* storedMessages(thread.id)).messages
          expect(stored.filter((m) => m.tool_call_id === "inh_inner_1").map((m) => m.content)).toStrictEqual([
            expect.stringMatching(/timed out/iu),
          ])
          const parentErr = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_bounded_parent")
          expect(parentErr).toMatchObject({ tool_status: "error", depth: 0 })
          expect(parentErr?.content ?? "").toMatch(/timed out/iu)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              parentContinue.release()
              innerToolLeave.release()
            }),
          ),
          Effect.provide(
            makeLayer(
              {
                provider: inheritedOuterProvider,
                models: [defineModel({ name: "inh_model", provider: inheritedSubProvider.factory, model: "inh-v1" })],
                tools: {
                  bounded_parent: defineTool({
                    description: "Bounded tool invoking unbounded prompt tool",
                    execute: async (state: ThreadState) => {
                      parentEntered.release()
                      await parentContinue.opened
                      return state.invokeTool("unbounded_sub", {})
                    },
                  }),
                  inner_waiter: defineTool({
                    description: "Waits inside nested prompt",
                    execute: async (state: ThreadState) => {
                      innerToolState = state
                      innerToolEntered.release()
                      await innerToolLeave.opened
                      return ok("too late")
                    },
                  }),
                },
                prompt: { tools: ["bounded_parent"] },
                prompts: [
                  definePrompt({
                    name: "unbounded_sub",
                    toolDescription: "Has no own timeout, inherits parent deadline",
                    model: "inh_model",
                    prompt: "Call waiter.",
                    tools: ["inner_waiter"],
                  }),
                ],
              },
              { toolTimeout: (name) => (name === "bounded_parent" ? Duration.millis(100) : undefined) },
            ),
          ),
        )

        const shorterEntered = gate()
        let shorterSignal: AbortSignal | undefined
        let childTimeoutResult: ToolResult | undefined
        const shorterSubProvider = stallingStreamProvider((signal) => {
          shorterSignal = signal
          shorterEntered.release()
        })
        const shorterOuterProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c_long_parent", name: "long_parent", arguments: {} }] },
          { text: "outer done after shorter sub cap" },
        ])

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "shorter"))
          yield* waitForOrSettled(shorterEntered, sent, "fast_cap_sub stream")
          yield* TestClock.adjust("40 millis")
          const delivery = yield* Fiber.join(sent)
          expect(shorterSignal?.aborted).toBe(true)
          expect(childTimeoutResult).toMatchObject({ status: "error" })
          expect(childTimeoutResult?.error ?? "").toMatch(/timed out/iu)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          const stored = (yield* storedMessages(thread.id)).messages
          const parentRow = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_long_parent")
          expect(parentRow).toMatchObject({ tool_status: "success", content: "parent-recovered" })
        }).pipe(
          Effect.provide(
            makeLayer(
              {
                provider: shorterOuterProvider,
                models: [
                  defineModel({ name: "short_cap_model", provider: () => shorterSubProvider, model: "short-cap-v1" }),
                ],
                tools: {
                  long_parent: defineTool({
                    description: "Has 200ms budget and calls 40ms prompt tool",
                    execute: async (state: ThreadState) => {
                      childTimeoutResult = await state.invokeTool("fast_cap_sub", {})
                      return ok("parent-recovered")
                    },
                  }),
                },
                prompt: { tools: ["long_parent"] },
                prompts: [
                  definePrompt({
                    name: "fast_cap_sub",
                    toolDescription: "Shorter own timeout than parent",
                    model: "short_cap_model",
                    prompt: "Stall.",
                  }),
                ],
              },
              {
                toolTimeout: (name) => {
                  if (name === "long_parent") {
                    return Duration.millis(200)
                  }
                  return name === "fast_cap_sub" ? Duration.millis(40) : undefined
                },
              },
            ),
          ),
        )
      }),
  )

  it.effect(
    "M2b-3 missing caller refusal: invokeTool targeting a prompt from a hook or at-rest handle (directly or through a function tool) returns an error ToolResult naming the caller/parentage limit, while a model-backed tool chain succeeds",
    () => {
      const subProvider = new ScriptedProvider([{ text: "model-backed-sub-ok" }])
      const outerProvider = new ScriptedProvider([
        { toolCalls: [{ id: "c_model_chain", name: "bridge_tool", arguments: { source: "model" } }] },
        { text: "outer finished cleanly" },
      ])

      const refusals: Record<string, ToolResult | undefined> = {}
      let hookRan = false

      const hooks = [
        defineHook({
          hook: "after_thread_created",
          id: "at_rest_created_hook",
          execute: async (state) => {
            refusals.atRestHookDirect = await state.invokeTool("target_sub", { source: "at-rest-hook-direct" })
            refusals.atRestHookChain = await state.invokeTool("bridge_tool", { source: "at-rest-hook-chain" })
          },
        }),
        defineHook({
          hook: "filter_messages",
          id: "in_run_filter_hook",
          execute: async (state, messages) => {
            if (!hookRan) {
              hookRan = true
              refusals.inRunHookDirect = await state.invokeTool("target_sub", { source: "in-run-hook-direct" })
              refusals.inRunHookChain = await state.invokeTool("bridge_tool", { source: "in-run-hook-chain" })
            }
            return messages
          },
        }),
      ]

      const tools = {
        bridge_tool: defineTool({
          description: "Forwards invocation to target_sub",
          args: z.object({ source: z.string() }),
          uses: ["target_sub"],
          execute: async (state: ThreadState, args: { source: string }) =>
            state.invokeTool("target_sub", { source: args.source }),
        }),
      }

      const live = makeLayer({
        provider: outerProvider,
        models: [defineModel({ name: "target_sub_model", provider: subProvider.factory, model: "target-sub-v1" })],
        hooks,
        tools,
        agent: { hooks: ["at_rest_created_hook"] },
        prompt: {
          hooks: ["in_run_filter_hook"],
          tools: ["bridge_tool"],
        },
        prompts: [
          definePrompt({
            name: "target_sub",
            toolDescription: "Prompt requiring a stored caller message",
            model: "target_sub_model",
            prompt: "Target sub prompt.",
            requiredSchema: z.object({ source: z.string() }),
          }),
        ],
      })

      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const rest = yield* stateAtRest(thread.id)

        refusals.atRestDirect = yield* Effect.promise(() => rest.invokeTool("target_sub", { source: "at-rest-direct" }))
        refusals.atRestChain = yield* Effect.promise(() => rest.invokeTool("bridge_tool", { source: "at-rest-chain" }))

        expect(subProvider.requests).toHaveLength(0)
        expect((yield* storedMessages(thread.id)).messages.filter((m) => (m.depth ?? 0) > 0)).toHaveLength(0)

        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

        for (const [label, result] of Object.entries(refusals)) {
          expect(result, `${label} should return an error ToolResult`).toMatchObject({ status: "error" })
          expect(result?.error ?? "", `${label} should name the caller/parent limit`).toMatch(/caller|parent/iu)
          expect(result?.error ?? "", `${label} should not return the old function-tools-only stub`).not.toMatch(
            /function tools only/iu,
          )
        }

        expect(subProvider.requests).toHaveLength(1)
        const stored = (yield* storedMessages(thread.id)).messages
        const modelCaller = stored.find((m) => m.role === "assistant" && m.tool_calls !== null)
        expect(modelCaller).toBeDefined()
        const modelChainResult = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_model_chain")
        expect(modelChainResult).toMatchObject({
          tool_status: "success",
          depth: 0,
          content: expect.stringContaining("model-backed-sub-ok"),
        })
        const nested = stored.filter((m) => m.depth === 1)
        expect(nested.length).toBeGreaterThanOrEqual(1)
        for (const row of nested) {
          expect(row.parent_id).toBe(modelCaller?.id)
        }
      }).pipe(Effect.provide(live))
    },
  )

  it.effect("a prompt tool result redacts a secret that needs escaping inside its tool-call arguments", () => {
    const secret = 'pa"ss\\wo\nrd-4242'
    const escaped = (text: string) => JSON.stringify(text).slice(1, -1)
    const forms = [secret, escaped(secret), escaped(escaped(secret))]
    const sub = new ScriptedProvider([
      { toolCalls: [{ id: "leak", name: "echo", arguments: { token: secret } }] },
      { text: "sub done" },
    ])
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "outer", name: "sub_prompt", arguments: {} }] },
      { text: "finished" },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      expect((yield* sendMessage(thread.id, "go")).outcome?.reason).toBe("stop_on_response")
      const result = (yield* storedMessages(thread.id)).messages.find((m) => m.tool_call_id === "outer")
      expect(result).toMatchObject({ tool_status: "success", content: expect.stringContaining("[redacted]") })
      for (const form of forms) {
        expect(holding(result, form)).toStrictEqual([])
        expect(holding(outer.requests[1], form)).toStrictEqual([])
      }
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider: outer,
            prompt: { tools: [{ name: "sub_prompt", includeToolCalls: true }] },
            models: [defineModel({ name: "sub_model", model: "sub", provider: sub.factory })],
            prompts: [
              definePrompt({
                name: "sub_prompt",
                toolDescription: "echo a token",
                model: "sub_model",
                prompt: "echo",
                variables: [{ name: "SUB_SEC", type: "secret", required: true, description: "Secret" }],
                tools: ["echo"],
              }),
            ],
            tools: { echo: defineTool({ description: "echo", execute: async () => ok("echoed") }) },
          },
          { instanceEnv: { SUB_SEC: secret } },
        ),
      ),
    )
  })

  it.effect("timeout cleanup delivers tool_call_done once to each done hook a stalled one kept waiting", () => {
    const stalled = gate()
    const release = gate()
    const first: string[] = []
    const second: [string, string][] = []
    const sub = new ScriptedProvider([
      { toolCalls: [{ id: "inner", name: "ok", arguments: {} }] },
      { text: "worker done" },
    ])
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "outer", name: "worker", arguments: {} }] },
      { text: "finished" },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
      yield* waitForOrSettled(stalled, sent, "stalled done hook")
      yield* TestClock.adjust("50 millis")
      expect((yield* Fiber.join(sent)).outcome?.reason).toBe("stop_on_response")
      release.release()
      yield* Effect.promise(() => sleep(0))
      expect(first).toStrictEqual(["inner"])
      expect(second).toStrictEqual([["inner", "success"]])
    }).pipe(
      Effect.ensuring(Effect.sync(release.release)),
      Effect.provide(
        makeLayer(
          {
            provider: outer,
            prompt: { tools: ["worker"] },
            models: [defineModel({ name: "worker_model", model: "worker", provider: sub.factory })],
            prompts: [
              definePrompt({
                name: "worker",
                toolDescription: "work",
                model: "worker_model",
                prompt: "work",
                hooks: ["stall_done", "record_done"],
                tools: ["ok"],
              }),
            ],
            hooks: [
              defineHook({
                id: "stall_done",
                hook: "tool_call_done",
                execute: async (_state, call) => {
                  first.push(call.id)
                  stalled.release()
                  await release.opened
                },
              }),
              defineHook({
                id: "record_done",
                hook: "tool_call_done",
                execute: async (_state, call, result) => {
                  second.push([call.id, result.status])
                },
              }),
            ],
            tools: { ok: defineTool({ description: "ok", execute: async () => ok("completed") }) },
          },
          { toolTimeout: (name) => (name === "worker" ? Duration.millis(50) : undefined) },
        ),
      ),
    )
  })

  it.effect(
    "a prompt tool result names the attachments of a nested tool result and redacts a secret in their names",
    () => {
      const secret = "attach-secret-7731"
      const sub = new ScriptedProvider([
        { toolCalls: [{ id: "inner", name: "report", arguments: {} }] },
        { text: "sub done" },
      ])
      const outer = new ScriptedProvider([
        { toolCalls: [{ id: "outer", name: "sub_prompt", arguments: {} }] },
        { text: "finished" },
      ])
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        expect((yield* sendMessage(thread.id, "go")).outcome?.reason).toBe("stop_on_response")
        const { messages } = yield* storedMessages(thread.id)
        expect(messages.find((m) => m.tool_call_id === "inner")?.tool_status).toBe("success")
        const result = messages.find((m) => m.tool_call_id === "outer")
        expect(result?.tool_status).toBe("success")
        expect(result?.content).toContain("/attachments/report.pdf")
        expect(result?.content).toContain("report [redacted].pdf")
        expect(holding(result, secret)).toStrictEqual([])
      }).pipe(
        Effect.provide(
          makeLayer(
            {
              provider: outer,
              prompt: { tools: [{ name: "sub_prompt", includeToolCalls: true }] },
              models: [defineModel({ name: "sub_model", model: "sub", provider: sub.factory })],
              prompts: [
                definePrompt({
                  name: "sub_prompt",
                  toolDescription: "write a report",
                  model: "sub_model",
                  prompt: "report",
                  variables: [{ name: "SUB_SEC", type: "secret", required: true, description: "Secret" }],
                  tools: ["report"],
                }),
              ],
              tools: {
                report: defineTool({
                  description: "report",
                  execute: async (state: ThreadState): Promise<ToolResult> => {
                    await state.writeFile("/attachments/report.pdf", "%", "application/pdf")
                    return {
                      status: "success",
                      result: "",
                      attachments: [
                        {
                          type: "file",
                          id: "report",
                          path: "/attachments/report.pdf",
                          name: `report ${secret}.pdf`,
                          mimeType: "application/pdf",
                          size: 1,
                        },
                      ],
                    }
                  },
                }),
              },
            },
            { instanceEnv: { SUB_SEC: secret } },
          ),
        ),
      )
    },
  )

  it.effect("a message a tool queues inside a nested prompt is stored after the outer tool result at depth 0", () => {
    const sub = new ScriptedProvider([
      { toolCalls: [{ id: "inner", name: "note", arguments: {} }] },
      { text: "sub done" },
    ])
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "outer", name: "sub_prompt", arguments: {} }] },
      { text: "finished" },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      expect((yield* sendMessage(thread.id, "go")).outcome?.reason).toBe("stop_on_response")
      const rows = (yield* storedMessages(thread.id)).messages
      const resultAt = rows.findIndex((m) => m.tool_call_id === "outer")
      const queuedAt = rows.findIndex((m) => m.content === "queued note")
      expect(resultAt).toBeGreaterThanOrEqual(0)
      expect(queuedAt).toBeGreaterThan(resultAt)
      expect(rows[queuedAt]).toMatchObject({ role: "user", depth: 0, parent_id: null })
      expect(holding(sub.requests, "queued note")).toStrictEqual([])
    }).pipe(
      Effect.provide(
        makeLayer({
          provider: outer,
          prompt: { tools: ["sub_prompt"] },
          models: [defineModel({ name: "sub_model", model: "sub", provider: sub.factory })],
          prompts: [
            definePrompt({
              name: "sub_prompt",
              toolDescription: "take a note",
              model: "sub_model",
              prompt: "note",
              tools: ["note"],
            }),
          ],
          tools: {
            note: defineTool({
              description: "note",
              execute: async (state: ThreadState) => {
                await state.queueMessage({ role: "user", content: "queued note" })
                return ok("noted")
              },
            }),
          },
        }),
      ),
    )
  })

  it.live("a nested prompt past its deadline sends no further model request", () => {
    const done: [string, string][] = []
    const sub = new ScriptedProvider([
      {
        toolCalls: [
          { id: "first", name: "ok", arguments: {} },
          { id: "second", name: "ok", arguments: {} },
        ],
      },
      { text: "worker done" },
    ])
    const outer = new ScriptedProvider([
      { toolCalls: [{ id: "outer", name: "worker", arguments: {} }] },
      { text: "finished" },
    ])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      expect((yield* sendMessage(thread.id, "go")).outcome?.reason).toBe("stop_on_response")
      expect(sub.requests).toHaveLength(1)
      const rows = (yield* storedMessages(thread.id)).messages
      expect(rows.find((m) => m.tool_call_id === "outer")).toMatchObject({
        depth: 0,
        tool_status: "error",
        content: expect.stringContaining("timed out"),
      })
      expect(rows.filter((m) => m.depth === 1 && m.role === "tool").map((m) => m.tool_call_id)).toStrictEqual([
        "first",
        "second",
      ])
      expect(done).toStrictEqual([
        ["first", "success"],
        ["second", "error"],
      ])
    }).pipe(
      Effect.provide(
        makeLayer(
          {
            provider: outer,
            prompt: { tools: ["worker"] },
            models: [defineModel({ name: "worker_model", model: "worker", provider: sub.factory })],
            prompts: [
              definePrompt({
                name: "worker",
                toolDescription: "work",
                model: "worker_model",
                prompt: "work",
                hooks: ["busy_done"],
                tools: ["ok"],
              }),
            ],
            hooks: [
              defineHook({
                id: "busy_done",
                hook: "tool_call_done",
                execute: async (_state, call, result) => {
                  done.push([call.id, result.status])
                  const until = Date.now() + 650
                  if (call.id === "first") {
                    while (Date.now() < until) {
                      // Busy-wait to block the event loop past the tool timeout.
                    }
                  }
                },
              }),
            ],
            tools: { ok: defineTool({ description: "ok", execute: async () => ok("completed") }) },
          },
          { toolTimeout: (name) => (name === "worker" ? Duration.millis(500) : undefined) },
        ),
      ),
    )
  })
})
