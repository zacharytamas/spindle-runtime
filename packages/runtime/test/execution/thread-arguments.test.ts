/* oxlint-disable vitest/max-expects -- Each test here asserts several facets of one run that a spec rule groups together. */
import { describe, expect, it } from "@effect/vitest"
import {
  defineAgent,
  defineHandler,
  defineHook,
  definePrompt,
  defineProvider,
  defineTool,
  providerEnv,
} from "@standardagents/spec"
import type { HandlerDefinition, PromptDefinition, ProviderRequest, ThreadState, ToolArgs } from "@standardagents/spec"
import { ConfigProvider, Effect, Layer } from "effect"
import { SqlClient } from "effect/sql/SqlClient"
import { z } from "zod"
import type { Project } from "#conformance/RuntimeDriver.ts"
import { holding, ok, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import { layer as supervisorLayer } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { inMemory } from "#runtime/test/store/contract-fixtures.ts"

const createThreadWithArgs = (agentId: string, args: unknown) =>
  createThread(agentId, { arguments: args as Readonly<Record<string, unknown>> })

const makeLayer = (
  setup: Setup & { readonly handlers?: Readonly<Record<string, HandlerDefinition>> },
  instanceEnv: Readonly<Record<string, string>> = {},
) => {
  const { handlers, ...rest } = setup
  const proj = project(rest)
  return Layer.mergeAll(
    registryOf((handlers ? { ...proj, handlers } : proj) as Project),
    Layer.provideMerge(supervisorLayer(), inMemory),
  ).pipe(Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromEnvRecord(instanceEnv))))
}

const threadCount = SqlClient.use((sql) => sql<{ count: number }>`SELECT count(*) AS count FROM threads`)
const rawThreadArgs = (threadId: string) =>
  SqlClient.use((sql) => sql<{ arguments: string }>`SELECT arguments FROM threads WHERE id = ${threadId}`)

describe("Thread arguments and prompt interpolation (M2b-2)", () => {
  it.effect(
    "rule 1: createThread validates arguments against side A requiredSchema, persists caller original plain JSON, and rejects invalid or non-plain arguments without creating a thread",
    () => {
      let createdHookArgs: Readonly<Record<string, unknown>> | undefined
      let createdHookCalls = 0
      const hooks = [
        defineHook({
          hook: "after_thread_created",
          id: "capture_args",
          execute: async (state) => {
            createdHookCalls += 1
            createdHookArgs = state.arguments
          },
        }),
      ]
      const schema = z.object({
        customer: z
          .string()
          .trim()
          .min(1)
          .transform((value) => `[${value}]`),
        tier: z.number().int().optional(),
      }) as unknown as ToolArgs
      const provider = new ScriptedProvider([])
      const live = makeLayer({
        provider,
        hooks,
        agent: { hooks: ["capture_args"] },
        prompt: { requiredSchema: schema },
        agents: [
          defineAgent({
            name: "no_schema",
            sideA: { prompt: "plain_prompt" },
            sideB: { human: true },
          }),
          defineAgent({
            name: "human_a",
            sideA: { human: true },
            sideB: { prompt: "assistant" },
          }),
        ],
        prompts: [
          definePrompt({
            name: "plain_prompt",
            toolDescription: "No schema",
            model: "scripted",
            prompt: "Plain system prompt.",
          }),
        ],
      })

      return Effect.gen(function* () {
        const missingErr = yield* Effect.flip(createThread("assistant"))
        expect(missingErr._tag).toBe("SetupError")
        expect((yield* threadCount)[0]?.count).toBe(0)
        expect(createdHookCalls).toBe(0)

        for (const bad of [
          {},
          { customer: "" },
          { customer: 42 },
          { customer: "ok", when: new Map() },
          ["not-an-object"],
        ]) {
          const err = yield* Effect.flip(createThreadWithArgs("assistant", bad))
          expect(["SetupError", "ValueNotJson"]).toContain(err._tag)
        }
        expect((yield* threadCount)[0]?.count).toBe(0)
        expect(createdHookCalls).toBe(0)

        const created = yield* createThreadWithArgs("assistant", {
          customer: "  alice  ",
          tier: 2,
          extra: "kept-original",
        })
        expect(created.arguments).toStrictEqual({ customer: "  alice  ", tier: 2, extra: "kept-original" })
        const [row] = yield* rawThreadArgs(created.id)
        expect(JSON.parse(row?.arguments ?? "{}")).toStrictEqual({
          customer: "  alice  ",
          tier: 2,
          extra: "kept-original",
        })
        expect(createdHookCalls).toBe(1)
        expect(createdHookArgs).toStrictEqual({ customer: "  alice  ", tier: 2, extra: "kept-original" })

        const plain = yield* createThreadWithArgs("no_schema", { freeform: [1, 2] })
        expect(plain.arguments).toStrictEqual({ freeform: [1, 2] })

        const humanSideA = yield* createThreadWithArgs("human_a", { unvalidatedAtCreate: true })
        expect(humanSideA.arguments).toStrictEqual({ unvalidatedAtCreate: true })
      }).pipe(Effect.provide(live))
    },
  )

  it.effect("rule 2: ThreadState.arguments is deep-frozen across every entry path", () => {
    const checkFrozen = (label: string, args: Record<string, unknown>, observed: string[]) => {
      expect(Object.isFrozen(args), `${label} root`).toBe(true)
      const nested = args.nested as { name: string; tags: string[] }
      expect(Object.isFrozen(nested), `${label} nested object`).toBe(true)
      expect(Object.isFrozen(nested.tags), `${label} nested array`).toBe(true)
      expect(() => {
        ;(args as Record<string, unknown>).added = 1
      }, `${label} root write`).toThrow(TypeError)
      expect(() => {
        nested.name = "mutated"
      }, `${label} nested write`).toThrow(TypeError)
      expect(() => {
        nested.tags.push("mutated")
      }, `${label} array push`).toThrow(TypeError)
      observed.push(label)
    }

    const seen: string[] = []
    const hooks = [
      defineHook({
        hook: "after_thread_created",
        id: "freeze_created",
        execute: async (state) => {
          checkFrozen("after_thread_created", state.arguments, seen)
        },
      }),
      defineHook({
        hook: "before_create_message",
        id: "freeze_before_create",
        execute: async (state, message) => {
          if (message.content === "go") {
            checkFrozen("before_create_message", state.arguments, seen)
          }
          return message
        },
      }),
      defineHook({
        hook: "filter_messages",
        id: "freeze_filter",
        execute: async (state, messages) => {
          if (!seen.includes("filter_messages")) {
            checkFrozen("filter_messages", state.arguments, seen)
          }
          return messages
        },
      }),
    ]
    const tools = {
      inspect_args: defineTool({
        description: "Inspects arguments",
        execute: async (state: ThreadState) => {
          checkFrozen(state.execution?.promptPath.length ? "tool" : "direct_tool", state.arguments, seen)
          return ok("frozen")
        },
      }),
    }
    const relayHandler = defineHandler({
      execute: async (state) => {
        checkFrozen("handler", state.arguments, seen)
        await state.injectMessage({ role: "assistant", content: "handled" })
      },
    })
    const provider = new ScriptedProvider([{ toolCalls: [{ name: "inspect_args", arguments: {} }] }, { text: "done" }])
    const live = makeLayer({
      provider,
      tools,
      hooks,
      handlers: { relay_handler: relayHandler },
      agent: { hooks: ["freeze_created", "freeze_before_create", "freeze_filter"] },
      agents: [
        defineAgent({
          name: "handler_agent",
          sideA: { handler: "relay_handler" },
          sideB: { human: true },
        }),
      ],
    })

    return Effect.gen(function* () {
      const payload = { nested: { name: "alice", tags: ["vip"] } }
      const thread = yield* createThreadWithArgs("assistant", payload)
      const rest = yield* stateAtRest(thread.id)
      checkFrozen("at_rest", rest.arguments, seen)
      yield* Effect.promise(() => rest.invokeTool("inspect_args", {}))
      const delivery = yield* sendMessage(thread.id, "go")
      expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })

      const handlerThread = yield* createThreadWithArgs("handler_agent", payload)
      const handlerDelivery = yield* sendMessage(handlerThread.id, "ping")
      expect(handlerDelivery.outcome).toMatchObject({ status: "idle", reason: "handler_idle" })

      expect(seen).toStrictEqual([
        "after_thread_created",
        "at_rest",
        "direct_tool",
        "before_create_message",
        "filter_messages",
        "tool",
        "handler",
      ])
    }).pipe(Effect.provide(live))
  })

  it.effect(
    "rules 3, 6: validates stored original arguments with safeParseAsync on every render without double-transforming, works in included prompts and side B, and restricts interpolation to top-level own keys",
    () =>
      Effect.gen(function* () {
        const schema = z.object({
          label: z
            .string()
            .refine(async (v) => v.startsWith("ok-"), "must start with ok-")
            .transform((v) => `<${v}>`),
          nested: z.object({ leaf: z.string() }),
        }) as unknown as ToolArgs
        const tools = {
          noop: defineTool({ description: "Noop", execute: async () => ok("done") }),
        }
        const provider = new ScriptedProvider([{ toolCalls: [{ name: "noop", arguments: {} }] }, { text: "finished" }])
        const live = makeLayer({
          provider,
          tools,
          prompt: {
            requiredSchema: schema,
            prompt: [
              { type: "text", content: "Root=" },
              { type: "env", property: "label" },
              { type: "text", content: " " },
              { type: "include", prompt: "child_inc" },
            ],
          } as Partial<PromptDefinition>,
          prompts: [
            definePrompt({
              name: "child_inc",
              toolDescription: "Included child",
              model: "scripted",
              prompt: [
                { type: "text", content: "Child=" },
                { type: "env", property: "label" },
                { type: "text", content: " " },
                { type: "include", prompt: "grandchild_inc" },
              ],
            }),
            definePrompt({
              name: "grandchild_inc",
              toolDescription: "Included grandchild",
              model: "scripted",
              prompt: [
                { type: "text", content: "Grand=" },
                { type: "env", property: "label" },
              ],
            }),
          ],
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThreadWithArgs("assistant", {
            label: "ok-1",
            nested: { leaf: "deep" },
            stripped: "not-in-schema",
          })
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })
          expect(provider.requests).toHaveLength(2)
          expect(provider.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "Root=<ok-1> Child=<ok-1> Grand=<ok-1>",
          })
          expect(provider.requests[1]?.messages[0]).toStrictEqual({
            role: "system",
            content: "Root=<ok-1> Child=<ok-1> Grand=<ok-1>",
          })
        }).pipe(Effect.provide(live))

        const sideBProvider = new ScriptedProvider([{ text: "from side B" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThreadWithArgs("assistant", {
            label: "ok-side-b",
            nested: { leaf: "x" },
          })
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(sideBProvider.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "SideB=<ok-side-b>",
          })
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: sideBProvider,
              humanOn: "a",
              prompt: {
                requiredSchema: schema,
                prompt: [
                  { type: "text", content: "SideB=" },
                  { type: "env", property: "label" },
                ],
              } as Partial<PromptDefinition>,
            }),
          ),
        )

        for (const badProp of ["toString", "constructor", "leaf", "nested.leaf", "stripped"]) {
          const badProvider = new ScriptedProvider([{ text: "never" }])
          yield* Effect.gen(function* () {
            const thread = yield* createThreadWithArgs("assistant", {
              label: "ok-1",
              nested: { leaf: "deep" },
              stripped: "not-in-schema",
            })
            const delivery = yield* sendMessage(thread.id, "go")
            expect(delivery.outcome, badProp).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
            expect(badProvider.requests, badProp).toHaveLength(0)
          }).pipe(
            Effect.provide(
              makeLayer({
                provider: badProvider,
                prompt: {
                  requiredSchema: schema,
                  prompt: [{ type: "env", property: badProp }],
                } as Partial<PromptDefinition>,
              }),
            ),
          )
        }
      }),
  )

  it.effect(
    "rules 4, 5: prompt without requiredSchema interpolates no thread arguments, and requiredSchema failure at render fails with SetupError before observe and dispatch",
    () =>
      Effect.gen(function* () {
        const noSchemaRefused = new ScriptedProvider([{ text: "never" }])
        const observedRefused: ProviderRequest[] = []
        yield* Effect.gen(function* () {
          const thread = yield* ThreadStore.use((store) =>
            store.createThread({ agentId: "assistant", arguments: { topic: "billing" } }),
          )
          const delivery = yield* sendMessage(thread.id, "go", {
            observe: (event) =>
              Effect.sync(() => {
                if (event.type === "request") {
                  observedRefused.push(event.request)
                }
              }),
          })
          expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
          expect(noSchemaRefused.requests).toHaveLength(0)
          expect(observedRefused).toHaveLength(0)
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: noSchemaRefused,
              prompt: { prompt: [{ type: "env", property: "topic" }] } as Partial<PromptDefinition>,
            }),
          ),
        )

        const noSchemaEnvFallback = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* ThreadStore.use((store) =>
            store.createThread({ agentId: "assistant", arguments: { topic: "from-args" } }),
          )
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(noSchemaEnvFallback.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "Topic: from-env",
          })
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: noSchemaEnvFallback,
              prompt: {
                prompt: [
                  { type: "text", content: "Topic: " },
                  { type: "env", property: "topic" },
                ],
                variables: [{ name: "topic", type: "text", required: false, description: "Topic" }],
                env: { topic: "from-env" },
              } as Partial<PromptDefinition>,
            }),
          ),
        )

        const storedInvalidProvider = new ScriptedProvider([{ text: "never" }])
        const observedInvalid: ProviderRequest[] = []
        yield* Effect.gen(function* () {
          const thread = yield* ThreadStore.use((store) =>
            store.createThread({ agentId: "assistant", arguments: { count: "not-a-number" } }),
          )
          const delivery = yield* sendMessage(thread.id, "go", {
            observe: (event) =>
              Effect.sync(() => {
                if (event.type === "request") {
                  observedInvalid.push(event.request)
                }
              }),
          })
          expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
          expect(storedInvalidProvider.requests).toHaveLength(0)
          expect(observedInvalid).toHaveLength(0)
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: storedInvalidProvider,
              prompt: {
                requiredSchema: z.object({ count: z.number() }),
                prompt: [{ type: "env", property: "count" }],
              } as Partial<PromptDefinition>,
            }),
          ),
        )

        const throwingProvider = new ScriptedProvider([{ text: "never" }])
        const throwingSchema = {
          safeParseAsync: async () => {
            throw new Error("schema crashed")
          },
          toJSONSchema: () => ({ type: "object" }),
        } as unknown as z.ZodType
        yield* Effect.gen(function* () {
          const thread = yield* ThreadStore.use((store) =>
            store.createThread({ agentId: "assistant", arguments: { x: "1" } }),
          )
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
          expect(throwingProvider.requests).toHaveLength(0)
        }).pipe(
          Effect.provide(
            makeLayer({
              provider: throwingProvider,
              prompt: {
                requiredSchema: throwingSchema,
                prompt: [{ type: "env", property: "x" }],
              } as Partial<PromptDefinition>,
            }),
          ),
        )
      }),
  )

  it.effect(
    "rule 7: refuses argument interpolation when the key shares a name with a secret-marked prompt variable, tool variable, or provider config",
    () =>
      Effect.gen(function* () {
        const secretValue = "secret-collision-99"
        const keyedProvider = new ScriptedProvider([{ text: "never" }])
        const cases: readonly (readonly [string, Setup])[] = [
          [
            "prompt secret variable",
            {
              provider: new ScriptedProvider([{ text: "never" }]),
              prompt: {
                requiredSchema: z.object({ API_TOKEN: z.string() }),
                variables: [{ name: "API_TOKEN", type: "secret", required: false, description: "Secret" }],
                prompt: [{ type: "env", property: "API_TOKEN" }],
              } as Partial<PromptDefinition>,
            },
          ],
          [
            "exposed tool secret variable",
            {
              provider: new ScriptedProvider([{ text: "never" }]),
              tools: {
                uses_secret: defineTool({
                  description: "Declares secret",
                  variables: [{ name: "API_TOKEN", type: "secret", required: false, description: "Secret" }],
                  execute: async () => ok("ok"),
                }),
              },
              prompt: {
                requiredSchema: z.object({ API_TOKEN: z.string() }),
                prompt: [{ type: "env", property: "API_TOKEN" }],
              } as Partial<PromptDefinition>,
            },
          ],
          [
            "provider config secret env",
            {
              provider: keyedProvider,
              model: {
                provider: defineProvider({
                  name: "keyed_arg_check",
                  baseProvider: keyedProvider.factory,
                  config: { apiKey: providerEnv("API_TOKEN", { valueType: "secret" }) },
                }),
              },
              prompt: {
                requiredSchema: z.object({ API_TOKEN: z.string() }),
                prompt: [{ type: "env", property: "API_TOKEN" }],
              } as Partial<PromptDefinition>,
            },
          ],
        ]

        for (const [label, setup] of cases) {
          yield* Effect.gen(function* () {
            const thread = yield* ThreadStore.use((store) =>
              store.createThread({ agentId: "assistant", arguments: { API_TOKEN: "caller-supplied" } }),
            )
            const delivery = yield* sendMessage(thread.id, "go")
            expect(delivery.outcome, label).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
            expect(delivery.outcome?.error?.message, label).toContain("API_TOKEN")
            expect(delivery.outcome?.error?.message, label).not.toContain(secretValue)
            expect(setup.provider.requests, label).toHaveLength(0)
          }).pipe(Effect.provide(makeLayer(setup, { API_TOKEN: secretValue })))
        }
      }),
  )

  it.effect(
    "rule 8: stringifies non-string validated arguments with JSON.stringify and falls through undefined optionals to declared text env or empty string",
    () =>
      Effect.gen(function* () {
        const schema = z.object({
          num: z.number(),
          flag: z.boolean(),
          nil: z.null(),
          arr: z.array(z.union([z.number(), z.string()])),
          obj: z.object({ k: z.number() }),
          optEnv: z.string().optional(),
          optEmpty: z.string().optional(),
        })
        const provider = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThreadWithArgs("assistant", {
            num: 42,
            flag: true,
            nil: null,
            arr: [1, "a"],
            obj: { k: 1 },
          })
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(provider.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: 'num=42 flag=true nil=null arr=[1,"a"] obj={"k":1} env=fallback empty=[]',
          })
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              prompt: {
                requiredSchema: schema,
                variables: [{ name: "optEnv", type: "text", required: false, description: "Fallback label" }],
                env: { optEnv: "fallback" },
                prompt: [
                  { type: "text", content: "num=" },
                  { type: "env", property: "num" },
                  { type: "text", content: " flag=" },
                  { type: "env", property: "flag" },
                  { type: "text", content: " nil=" },
                  { type: "env", property: "nil" },
                  { type: "text", content: " arr=" },
                  { type: "env", property: "arr" },
                  { type: "text", content: " obj=" },
                  { type: "env", property: "obj" },
                  { type: "text", content: " env=" },
                  { type: "env", property: "optEnv" },
                  { type: "text", content: " empty=[" },
                  { type: "env", property: "optEmpty" },
                  { type: "text", content: "]" },
                ],
              } as Partial<PromptDefinition>,
            }),
          ),
        )

        const instanceFallthrough = new ScriptedProvider([{ text: "never" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThreadWithArgs("assistant", {})
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "failed", reason: "fatal_error", steps: 0 })
          expect(instanceFallthrough.requests).toHaveLength(0)
        }).pipe(
          Effect.provide(
            makeLayer(
              {
                provider: instanceFallthrough,
                prompt: {
                  requiredSchema: z.object({ optInst: z.string().optional() }),
                  variables: [{ name: "optInst", type: "text", required: false, description: "Instance fallback" }],
                  prompt: [{ type: "env", property: "optInst" }],
                } as Partial<PromptDefinition>,
              },
              { optInst: "from-instance-secret" },
            ),
          ),
        )
      }),
  )

  it.effect("reads declared optional output fields in programmatic pipe and union schemas", () =>
    Effect.gen(function* () {
      const object = z.object({ opt: z.string().optional() })
      for (const schema of [z.looseObject({}).pipe(object), z.union([object, z.object({ other: z.string() })])]) {
        const provider = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const { outcome } = yield* sendMessage(thread.id, "go")
          expect(outcome?.reason).toBe("stop_on_response")
          expect(provider.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "" })
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              prompt: {
                requiredSchema: schema as unknown as ToolArgs,
                prompt: [{ type: "env", property: "opt" }],
              },
            }),
          ),
        )
      }
    }),
  )

  it.effect("requires opaque programmatic transforms to return the interpolated field", () => {
    const provider = new ScriptedProvider([])
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const { outcome } = yield* sendMessage(thread.id, "go")
      expect(outcome?.error?.message).toContain("interpolates raw")
      expect(provider.requests).toHaveLength(0)
    }).pipe(
      Effect.provide(
        makeLayer({
          provider,
          prompt: {
            requiredSchema: z
              .object({ raw: z.string().optional() })
              .transform(() => ({ out: "ok" })) as unknown as ToolArgs,
            prompt: [{ type: "env", property: "raw" }],
          },
        }),
      ),
    )
  })

  it.effect("rejects invalid transform outputs before dispatch", () =>
    Effect.gen(function* () {
      for (const output of ["sample", { value: 1n }]) {
        const provider = new ScriptedProvider([])
        yield* Effect.gen(function* () {
          const thread = yield* ThreadStore.use((store) => store.createThread({ agentId: "assistant" }))
          const { outcome } = yield* sendMessage(thread.id, "go")
          expect(outcome).toMatchObject({ reason: "fatal_error", steps: 0 })
          expect(outcome?.error?.message).toMatch(/requiredSchema|not JSON/u)
          expect(provider.requests).toHaveLength(0)
        }).pipe(
          Effect.provide(
            makeLayer({
              provider,
              prompt: {
                requiredSchema: z.object({}).transform(() => output) as unknown as ToolArgs,
                prompt: [{ type: "env", property: "value" }],
              },
            }),
          ),
        )
      }
    }),
  )

  it.effect(
    "rule 9: sanitizes CRLF, CR, ASCII controls, and Unicode BiDi overrides in interpolated argument strings while preserving tab and LF",
    () => {
      const strippedCodes = [
        ...Array.from({ length: 9 }, (_, i) => i),
        0x0b,
        0x0c,
        ...Array.from({ length: 18 }, (_, i) => 0x0e + i),
        0x7f,
        0x20_0e,
        0x20_0f,
        0x20_2a,
        0x20_2b,
        0x20_2c,
        0x20_2d,
        0x20_2e,
        0x20_66,
        0x20_67,
        0x20_68,
        0x20_69,
      ]
      const dirty = `A\r\n\r\t\n${String.fromCodePoint(...strippedCodes)}B`
      const provider = new ScriptedProvider([{ text: "done" }])
      const live = makeLayer({
        provider,
        prompt: {
          requiredSchema: z.object({ text: z.string() }),
          prompt: [{ type: "env", property: "text" }],
        } as Partial<PromptDefinition>,
      })
      return Effect.gen(function* () {
        const thread = yield* createThreadWithArgs("assistant", { text: dirty })
        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
        expect(provider.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "A\n\n\t\nB" })
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "rules 10, 11: redacts known secrets in argument strings before sanitization and catches secrets learned later in filter_messages that match only after sanitization",
    () =>
      Effect.gen(function* () {
        const bidiSecret = "pass\u202Eword123"
        const collapsingSecret = "abc\u202E\u202E\u202E\u202E\u202E"
        let seenByAfterSystem = ""
        const captureHook = defineHook({
          hook: "after_system_message",
          id: "capture_system",
          execute: async (_state, system) => {
            seenByAfterSystem = system
            return system
          },
        })
        const declares = {
          noop: defineTool({
            description: "Declares secrets",
            variables: [
              { name: "BIDI_SEC", type: "secret", required: true, description: "BiDi secret" },
              { name: "COLLAPSE_SEC", type: "secret", required: true, description: "Collapsing secret" },
            ],
            execute: async () => ok("ok"),
          }),
        }
        const beforeSanProvider = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThreadWithArgs("assistant", {
            note: `one=${bidiSecret} two=${collapsingSecret}`,
          })
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(seenByAfterSystem).toBe("one=[redacted] two=[redacted]")
          expect(beforeSanProvider.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "one=[redacted] two=[redacted]",
          })
        }).pipe(
          Effect.provide(
            makeLayer(
              {
                provider: beforeSanProvider,
                tools: declares,
                hooks: [captureHook],
                prompt: {
                  requiredSchema: z.object({ note: z.string() }),
                  hooks: ["capture_system"],
                  prompt: [{ type: "env", property: "note" }],
                } as Partial<PromptDefinition>,
              },
              { BIDI_SEC: bidiSecret, COLLAPSE_SEC: collapsingSecret },
            ),
          ),
        )

        let lateAfterSystem = ""
        const lateObserved: ProviderRequest[] = []
        const lateHooks = [
          defineHook({
            hook: "after_system_message",
            id: "late_after_system",
            execute: async (_state, system) => {
              lateAfterSystem = system
              return system
            },
          }),
          defineHook({
            hook: "filter_messages",
            id: "late_learn_bidi",
            execute: async (state, messages) => {
              await state.instanceEnv?.("LATE_BIDI")
              return messages
            },
          }),
        ]
        const lateProvider = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThreadWithArgs("assistant", {
            note: `val=${bidiSecret}`,
          })
          const delivery = yield* sendMessage(thread.id, "go", {
            observe: (event) =>
              Effect.sync(() => {
                if (event.type === "request") {
                  const { signal, ...data } = event.request
                  lateObserved.push({ ...structuredClone(data), ...(signal && { signal }) })
                }
              }),
          })
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(lateAfterSystem).toBe("val=password123")
          expect(lateObserved).toHaveLength(1)
          expect(lateObserved[0]?.messages[0]).toStrictEqual({ role: "system", content: "val=[redacted]" })
          expect(lateProvider.requests[0]?.messages[0]).toStrictEqual({ role: "system", content: "val=[redacted]" })
          expect(holding([lateObserved, lateProvider.requests], "password123")).toStrictEqual([])
        }).pipe(
          Effect.provide(
            makeLayer(
              {
                provider: lateProvider,
                hooks: lateHooks,
                prompt: {
                  requiredSchema: z.object({ note: z.string() }),
                  hooks: ["late_after_system", "late_learn_bidi"],
                  prompt: [{ type: "env", property: "note" }],
                } as Partial<PromptDefinition>,
              },
              { LATE_BIDI: bidiSecret },
            ),
          ),
        )
      }),
  )
})
