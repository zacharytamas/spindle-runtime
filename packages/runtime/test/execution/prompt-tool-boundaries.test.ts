import { describe, expect, it } from "@effect/vitest"
import {
  defineHook,
  defineModel,
  definePrompt,
  defineProvider,
  defineTool,
  type LLMMessage,
  type LLMProviderInterface,
  ProviderError,
  type ProviderRequest,
  type ProviderStreamChunk,
  providerEnv,
  type ThreadState,
  type ToolResult,
} from "@standardagents/spec"
import { ConfigProvider, Duration, Effect, Fiber, Layer } from "effect"
import { TestClock } from "effect/testing"
import { z } from "zod"
import { ScriptedProvider } from "../../../conformance/src/ScriptedProvider.ts"
import { attempt, gate, holding, ok, project, type Setup } from "../../../conformance/src/scenarios/harness.ts"
import { MaxPromptDepth } from "../../src/execution/prompt-tool.ts"
import type { ExecutionEvent } from "../../src/execution/step.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "../../src/execution/ThreadSupervisor.ts"
import { createThread, sendMessage, stateAtRest } from "../../src/execution/trigger.ts"
import { MessageStore } from "../../src/store/MessageStore.ts"
import { registryOf } from "../spindle-driver.ts"
import { inMemory } from "../store/contract-fixtures.ts"

const makeLayer = (
  setup: Setup,
  options: {
    readonly instanceEnv?: Readonly<Record<string, string>>
    readonly toolTimeout?: (name: string) => Duration.Duration | undefined
    readonly stepCap?: number
  } = {},
) =>
  Layer.mergeAll(
    registryOf(project(setup)),
    Layer.provideMerge(
      supervisorLayer({
        ...(options.toolTimeout ? { toolTimeout: options.toolTimeout } : {}),
        ...(options.stepCap !== undefined ? { stepCap: options.stepCap } : {}),
      }),
      inMemory,
    ),
    ConfigProvider.layer(ConfigProvider.fromEnvRecord(options.instanceEnv ?? {})),
  )

const storedMessages = (threadId: string) =>
  MessageStore.use((store) => store.getMessages(threadId, { order: "asc", includeSilent: true }))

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
  initialChunks: ReadonlyArray<ProviderStreamChunk> = [],
): LLMProviderInterface => {
  const scripted = new ScriptedProvider([])
  return {
    ...scripted,
    generate: scripted.generate.bind(scripted),
    stream: async (request) => {
      onStart(request.signal, request)
      return (async function* (): AsyncGenerator<ProviderStreamChunk> {
        for (const chunk of initialChunks) yield chunk
        await new Promise<void>((resolve) => {
          if (request.signal?.aborted) resolve()
          else request.signal?.addEventListener("abort", () => resolve(), { once: true })
        })
        throw new Error("aborted")
      })()
    },
  }
}

describe("Prompt tool budgets, secrets, final check, deadlines, and missing-caller refusal (M2b-3)", () => {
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

  it.effect("concurrent direct prompt calls share the last model step", () => {
    const metadata = gate()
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
        models: [defineModel({ name: "child_model", model: "nested", provider: child.factory })],
        prompts: [definePrompt({ name: "worker", toolDescription: "answers", model: "child_model", prompt: "answer" })],
        prompt: { tools: ["both"] },
        tools: {
          both: defineTool({
            description: "starts two prompt calls",
            execute: async (state: ThreadState) => {
              results.push(...(await Promise.all([state.invokeTool("worker", {}), state.invokeTool("worker", {})])))
              metadata.release()
              return ok("done")
            },
          }),
        },
      },
      { stepCap: 2 },
    )
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "go")
      expect(delivery.outcome).toMatchObject({ status: "idle", reason: "max_total_steps", steps: 2 })
      expect(child.requests).toHaveLength(1)
      expect(delivery.outcome?.modelCalls.at(-1)?.metadata).toEqual({ source: "worker" })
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
          const summary =
            errTool?.role === "tool" && typeof errTool.content !== "string" && !Array.isArray(errTool.content)
              ? errTool.content.type === "error"
                ? `capped:${errTool.content.error}`
                : errTool.content.text
              : typeof errTool?.content === "string"
                ? errTool.content
                : "unwound"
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
          expect(depth8ToolErr?.content ?? "").toMatch(/depth|recursion|limit/i)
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
          expect(depth8Err?.content ?? "").toMatch(/depth|recursion|limit/i)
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
            expect(holding(row, leakedSecret)).toEqual([])
          }
          expect(holding(resilientOuterProvider.requests, leakedSecret)).toEqual([])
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
          expect(holding(outerSubResult, s), `outer sub result leaked ${s}`).toEqual([])
          expect(holding(innerToolResult, s), `inner tool result leaked ${s}`).toEqual([])
          expect(holding(outerVerifyResult, s), `outer verify result leaked ${s}`).toEqual([])
          expect(holding(outerProvider.requests, s), `outer provider request leaked ${s}`).toEqual([])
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
      const observedRequests: Array<ProviderRequest> = []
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
            const extra: Array<LLMMessage> = [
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

        const validReq = validSubProvider.requests[0]
        const observedValid = observedRequests.find((req) => req.model === "valid-sub-v1")
        expect(validReq).toBeDefined()
        expect(observedValid).toBeDefined()
        for (const req of [validReq, observedValid]) {
          expect(req?.messages[0]).toEqual({ role: "system", content: "Nested base. sys=[redacted]" })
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
        expect(brokenRow?.content ?? "").toMatch(/missing tool result|Invalid model request/i)
        expect(holding(brokenRow, secret)).toEqual([])

        expect(invokedBrokenResult).toMatchObject({ status: "error" })
        expect(invokedBrokenResult?.error ?? "").toMatch(/missing tool result|Invalid model request/i)
        expect(holding(invokedBrokenResult, secret)).toEqual([])
      }).pipe(Effect.provide(live))
    },
  )

  it.effect(
    "secrets.md §5.3 rule 6 & §6.2 rule 2: inherited monotonic deadline via TestClock aborts stalled inner model streams, expires active inner handles, abandons streamed calls via tool_call_done, and honors shorter own vs parent deadlines",
    () =>
      Effect.gen(function* () {
        const directEntered = gate()
        let directSignal: AbortSignal | undefined
        const directDoneEvents: Array<ToolResult> = []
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
              if (call.id === "streamed_inner_1") directDoneEvents.push(result)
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
          expect(outerErr?.content ?? "").toMatch(/timed out/i)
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
          const parentErr = stored.find((m) => m.role === "tool" && m.tool_call_id === "c_bounded_parent")
          expect(parentErr).toMatchObject({ tool_status: "error", depth: 0 })
          expect(parentErr?.content ?? "").toMatch(/timed out/i)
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
          expect(childTimeoutResult?.error ?? "").toMatch(/timed out/i)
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
                toolTimeout: (name) =>
                  name === "long_parent"
                    ? Duration.millis(200)
                    : name === "fast_cap_sub"
                      ? Duration.millis(40)
                      : undefined,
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
          expect(result?.error ?? "", `${label} should name the caller/parent limit`).toMatch(/caller|parent/i)
          expect(result?.error ?? "", `${label} should not return the old function-tools-only stub`).not.toMatch(
            /function tools only/i,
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
        for (const row of nested) expect(row.parent_id).toBe(modelCaller?.id)
      }).pipe(Effect.provide(live))
    },
  )
})
