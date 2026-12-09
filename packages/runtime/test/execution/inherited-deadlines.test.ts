import { describe, expect, it } from "@effect/vitest"
import { defineHook, defineTool } from "@standardagents/spec"
import type { Message, ThreadState, ToolResult } from "@standardagents/spec"
import { Clock, Duration, Effect, Fiber, Layer, Logger } from "effect"
import { TestClock } from "effect/testing"
import { attempt, gate, ok, project } from "#conformance/scenarios/harness.ts"
import type { Setup } from "#conformance/scenarios/harness.ts"
import { ScriptedProvider } from "#conformance/ScriptedProvider.ts"
import type { ScriptStep } from "#conformance/ScriptedProvider.ts"
import { HookTimeout } from "#runtime/execution/hooks.ts"
import { layer as supervisorLayer, ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { createThread, sendMessage } from "#runtime/execution/trigger.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { registryOf } from "#runtime/test/spindle-driver.ts"
import { inMemory, storedMessages } from "#runtime/test/store/contract-fixtures.ts"

const waitFor = (g: ReturnType<typeof gate>) => Effect.promise(() => g.opened)
const makeFixture = (
  setup: Setup,
  options: {
    readonly hookTimeout?: Duration.Duration
    readonly toolTimeout?: (name: string) => Duration.Duration | undefined
    readonly logs?: string[]
  } = {},
) =>
  Layer.mergeAll(
    registryOf(project(setup)),
    Layer.provideMerge(supervisorLayer(options.toolTimeout ? { toolTimeout: options.toolTimeout } : {}), inMemory),
    options.hookTimeout ? Layer.succeed(HookTimeout, options.hookTimeout) : Layer.empty,
    options.logs
      ? Logger.layer([Logger.make((entry) => options.logs?.push(Logger.formatSimple.log(entry)))])
      : Layer.empty,
  )

describe("Inherited monotonic deadlines (M2b-2)", () => {
  it.effect(
    "rule 1: hook and tool deadlines use Clock.monotonicTimeNanos and ignore forward and backward wall-clock jumps",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock
        let wallOffsetMs = 0
        const skewedClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe() + wallOffsetMs,
          currentTimeMillis: Effect.sync(() => baseClock.currentTimeMillisUnsafe() + wallOffsetMs),
          currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n,
          currentTimeNanos: Effect.sync(() => baseClock.currentTimeNanosUnsafe() + BigInt(wallOffsetMs) * 1_000_000n),
          monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe(),
          monotonicTimeNanos: baseClock.monotonicTimeNanos,
          sleep: (duration) => baseClock.sleep(duration),
        }

        const forwardEntered = gate()
        const forwardLeave = gate()
        const forwardHook = defineHook({
          hook: "after_system_message",
          id: "wall_forward",
          execute: async (_state, system) => {
            wallOffsetMs = 1_000_000
            forwardEntered.release()
            await forwardLeave.opened
            return `${system} [kept]`
          },
        })
        const toolEntered = gate()
        const toolLeave = gate()
        const wallTool = defineTool({
          description: "Survives wall jump",
          execute: async () => {
            wallOffsetMs = 2_000_000
            toolEntered.release()
            await toolLeave.opened
            return ok("tool-survived")
          },
        })
        const forwardProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c1", name: "wall_tool", arguments: {} }] },
          { text: "done" },
        ])
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(forwardEntered)
          yield* TestClock.adjust("50 millis")
          forwardLeave.release()
          yield* waitFor(toolEntered)
          yield* TestClock.adjust("50 millis")
          toolLeave.release()
          const delivery = yield* Fiber.join(sent)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })
          expect(forwardProvider.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "You are a test assistant. [kept]",
          })
          expect((yield* storedMessages(thread.id)).messages.find((m) => m.role === "tool")?.content).toBe(
            "tool-survived",
          )
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              forwardLeave.release()
              toolLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: forwardProvider,
                tools: { wall_tool: wallTool },
                hooks: [forwardHook],
                prompt: { hooks: ["wall_forward"] },
              },
              { hookTimeout: Duration.millis(100), toolTimeout: () => Duration.millis(100) },
            ),
          ),
          Effect.provideService(Clock.Clock, skewedClock),
        )

        wallOffsetMs = 0
        const backEntered = gate()
        const backLeave = gate()
        const backHook = defineHook({
          hook: "after_system_message",
          id: "wall_backward",
          execute: async (_state, system) => {
            wallOffsetMs = -1_000_000
            backEntered.release()
            await backLeave.opened
            return `${system} [late]`
          },
        })
        const backProvider = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(backEntered)
          yield* TestClock.adjust("100 millis")
          backLeave.release()
          const delivery = yield* Fiber.join(sent)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 1 })
          expect(backProvider.requests[0]?.messages[0]).toStrictEqual({
            role: "system",
            content: "You are a test assistant.",
          })
        }).pipe(
          Effect.ensuring(Effect.sync(backLeave.release)),
          Effect.provide(
            makeFixture(
              { provider: backProvider, hooks: [backHook], prompt: { hooks: ["wall_backward"] } },
              { hookTimeout: Duration.millis(100) },
            ),
          ),
          Effect.provideService(Clock.Clock, skewedClock),
        )
      }),
  )

  it.effect(
    "rule 2: nested write hooks inherit min(parentDeadline, ownDeadline) from outer hooks in a run, at rest in after_thread_created, and from bounded tools",
    () =>
      Effect.gen(function* () {
        const outerEntered = gate()
        const outerStartWrite = gate()
        const innerEntered = gate()
        const innerLeave = gate()
        let innerState: ThreadState | undefined
        let outerWriteOutcome = ""

        const hooks = [
          defineHook({
            hook: "filter_messages",
            id: "outer_filter",
            execute: async (state, messages) => {
              outerEntered.release()
              await outerStartWrite.opened
              outerWriteOutcome = await attempt(() => state.injectMessage({ role: "user", content: "from-outer" }))
              return messages
            },
          }),
          defineHook({
            hook: "before_create_message",
            id: "inner_create",
            execute: async (state, message) => {
              if (message.content === "from-outer") {
                innerState = state
                innerEntered.release()
                await innerLeave.opened
              }
              return message
            },
          }),
        ]
        const provider = new ScriptedProvider([{ text: "done" }])
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(outerEntered)
          yield* TestClock.adjust("70 millis")
          outerStartWrite.release()
          yield* waitFor(innerEntered)
          yield* TestClock.adjust("29 millis")
          expect(
            yield* Effect.promise(() => innerState?.getValue("live-check") ?? Promise.resolve("missing")),
          ).toBeNull()
          yield* TestClock.adjust("1 millis")
          expect(yield* Effect.promise(() => attempt(() => innerState?.setValue("late", true)))).toBe("HookExpired")
          innerLeave.release()
          const delivery = yield* Fiber.join(sent)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(outerWriteOutcome).toBe("HookFailed")
          expect((yield* storedMessages(thread.id)).messages.some((m) => m.content === "from-outer")).toBe(false)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              outerStartWrite.release()
              innerLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              { provider, hooks, prompt: { hooks: ["outer_filter", "inner_create"] } },
              { hookTimeout: Duration.millis(100) },
            ),
          ),
        )

        const restOuterEntered = gate()
        const restStartWrite = gate()
        const restInnerEntered = gate()
        const restInnerLeave = gate()
        let restInnerState: ThreadState | undefined
        const restHooks = [
          defineHook({
            hook: "after_thread_created",
            id: "rest_outer",
            execute: async (state) => {
              restOuterEntered.release()
              await restStartWrite.opened
              await state.injectMessage({ role: "user", content: "rest-nested" }).catch(() => undefined)
            },
          }),
          defineHook({
            hook: "before_create_message",
            id: "rest_inner",
            execute: async (state, message) => {
              if (message.content === "rest-nested") {
                restInnerState = state
                restInnerEntered.release()
                await restInnerLeave.opened
              }
              return message
            },
          }),
        ]
        yield* Effect.gen(function* () {
          const creating = yield* Effect.forkChild(createThread("assistant"))
          yield* waitFor(restOuterEntered)
          yield* TestClock.adjust("60 millis")
          restStartWrite.release()
          yield* waitFor(restInnerEntered)
          yield* TestClock.adjust("40 millis")
          expect(yield* Effect.promise(() => attempt(() => restInnerState?.setValue("late", true)))).toBe("HookExpired")
          restInnerLeave.release()
          const thread = yield* Fiber.join(creating)
          expect((yield* storedMessages(thread.id)).messages).toHaveLength(0)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              restStartWrite.release()
              restInnerLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([]),
                hooks: restHooks,
                agent: { hooks: ["rest_outer", "rest_inner"] },
              },
              { hookTimeout: Duration.millis(100) },
            ),
          ),
        )

        const toolEntered = gate()
        const toolStartWrite = gate()
        const toolHookEntered = gate()
        const toolHookLeave = gate()
        let toolHookState: ThreadState | undefined
        const boundedTool = defineTool({
          description: "Writes near tool deadline",
          execute: async (state: ThreadState) => {
            toolEntered.release()
            await toolStartWrite.opened
            await state.injectMessage({ role: "user", content: "from-bounded-tool" }).catch(() => undefined)
            return ok("done")
          },
        })
        const toolWriteHook = defineHook({
          hook: "before_create_message",
          id: "slow_write_hook",
          execute: async (state, message) => {
            if (message.content === "from-bounded-tool") {
              toolHookState = state
              toolHookEntered.release()
              await toolHookLeave.opened
            }
            return message
          },
        })
        const boundedToolProvider = new ScriptedProvider([
          { toolCalls: [{ id: "c1", name: "bounded", arguments: {} }] },
          { text: "done" },
        ])
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(toolEntered)
          yield* TestClock.adjust("30 millis")
          toolStartWrite.release()
          yield* waitFor(toolHookEntered)
          yield* TestClock.adjust("20 millis")
          expect(yield* Effect.promise(() => attempt(() => toolHookState?.setValue("late", true)))).toBe("HookExpired")
          toolHookLeave.release()
          yield* Fiber.join(sent)
          expect((yield* storedMessages(thread.id)).messages.some((m) => m.content === "from-bounded-tool")).toBe(false)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              toolStartWrite.release()
              toolHookLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: boundedToolProvider,
                tools: { bounded: boundedTool },
                hooks: [toolWriteHook],
                prompt: { hooks: ["slow_write_hook"] },
              },
              { hookTimeout: Duration.seconds(30), toolTimeout: () => Duration.millis(50) },
            ),
          ),
        )

        const unboundedToolEntered = gate()
        const unboundedToolWrite = gate()
        const depth1Entered = gate()
        const depth1Write = gate()
        const depth2Entered = gate()
        const depth2Leave = gate()
        let depth2State: ThreadState | undefined
        const unboundedTool = defineTool({
          description: "Runs without a tool timeout then triggers nested hooks",
          execute: async (state: ThreadState) => {
            unboundedToolEntered.release()
            await unboundedToolWrite.opened
            await state.injectMessage({ role: "user", content: "depth-1-write" })
            return ok("unbounded-ok")
          },
        })
        const depthHooks = [
          defineHook({
            hook: "before_create_message",
            id: "nested_depth_hook",
            execute: async (state, message) => {
              if (message.content === "depth-1-write") {
                depth1Entered.release()
                await depth1Write.opened
                await state.injectMessage({ role: "user", content: "depth-2-write" }).catch(() => undefined)
              } else if (message.content === "depth-2-write") {
                depth2State = state
                depth2Entered.release()
                await depth2Leave.opened
              }
              return message
            },
          }),
        ]
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(unboundedToolEntered)
          yield* TestClock.adjust("200 millis")
          unboundedToolWrite.release()
          yield* waitFor(depth1Entered)
          yield* TestClock.adjust("60 millis")
          depth1Write.release()
          yield* waitFor(depth2Entered)
          yield* TestClock.adjust("40 millis")
          expect(yield* Effect.promise(() => attempt(() => depth2State?.setValue("late-d2", true)))).toBe("HookExpired")
          depth2Leave.release()
          yield* Fiber.join(sent)
          expect((yield* storedMessages(thread.id)).messages.some((m) => m.content === "depth-2-write")).toBe(false)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              unboundedToolWrite.release()
              depth1Write.release()
              depth2Leave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([
                  { toolCalls: [{ id: "c1", name: "unbounded", arguments: {} }] },
                  { text: "done" },
                ]),
                tools: { unbounded: unboundedTool },
                hooks: depthHooks,
                prompt: { hooks: ["nested_depth_hook"] },
              },
              { hookTimeout: Duration.millis(100) },
            ),
          ),
        )
      }),
  )

  it.effect(
    "rule 3, §6.3 #5: nested invokeTool from hooks (in run and at rest) and bounded tools inherits min(parentDeadline, ownToolDeadline) including multi-hop chains",
    () =>
      Effect.gen(function* () {
        for (const childLimit of [undefined, Duration.millis(500)] as const) {
          const hookEntered = gate()
          const hookInvoke = gate()
          const childEntered = gate()
          const childLeave = gate()
          let childState: ThreadState | undefined
          let invokeResult: ToolResult | undefined

          const hooks = [
            defineHook({
              hook: "filter_messages",
              id: "invoke_from_filter",
              execute: async (state, messages) => {
                hookEntered.release()
                await hookInvoke.opened
                invokeResult = await state.invokeTool("child", {})
                return messages
              },
            }),
          ]
          const tools = {
            child: defineTool({
              description: "Child tool",
              execute: async (state: ThreadState) => {
                childState = state
                childEntered.release()
                await childLeave.opened
                return ok("late-child")
              },
            }),
          }
          yield* Effect.gen(function* () {
            const thread = yield* createThread("assistant")
            const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
            yield* waitFor(hookEntered)
            yield* TestClock.adjust("60 millis")
            hookInvoke.release()
            yield* waitFor(childEntered)
            yield* TestClock.adjust("39 millis")
            yield* Effect.promise(
              () => childState?.setValue("before-expiry", true) ?? Promise.reject(new Error("missing child state")),
            )
            yield* TestClock.adjust("1 millis")
            expect(yield* Effect.promise(() => attempt(() => childState?.setValue("after-expiry", true)))).toBe(
              "HandleExpired",
            )
            childLeave.release()
            yield* Fiber.join(sent)
            expect(invokeResult).toStrictEqual({
              status: "error",
              error: "Tool child timed out at its inherited deadline",
            })
            expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "before-expiry"))).toBe(true)
            expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "after-expiry"))).toBeNull()
          }).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                hookInvoke.release()
                childLeave.release()
              }),
            ),
            Effect.provide(
              makeFixture(
                {
                  provider: new ScriptedProvider([{ text: "done" }]),
                  tools,
                  hooks,
                  prompt: { hooks: ["invoke_from_filter"] },
                },
                {
                  hookTimeout: Duration.millis(100),
                  ...(childLimit ? { toolTimeout: () => childLimit } : {}),
                },
              ),
            ),
          )
        }

        const parentEntered = gate()
        const parentInvoke = gate()
        const nestedEntered = gate()
        const nestedLeave = gate()
        let nestedState: ThreadState | undefined
        const toolChain = {
          outer: defineTool({
            description: "Bounded outer tool",
            execute: async (state: ThreadState) => {
              parentEntered.release()
              await parentInvoke.opened
              await state.invokeTool("inner", {})
              return ok("outer-done")
            },
          }),
          inner: defineTool({
            description: "Unbounded inner tool",
            execute: async (state: ThreadState) => {
              nestedState = state
              nestedEntered.release()
              await nestedLeave.opened
              return ok("inner-done")
            },
          }),
        }
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(parentEntered)
          yield* TestClock.adjust("40 millis")
          parentInvoke.release()
          yield* waitFor(nestedEntered)
          yield* TestClock.adjust("60 millis")
          expect(yield* Effect.promise(() => attempt(() => nestedState?.setValue("late-inner", true)))).toBe(
            "HandleExpired",
          )
          nestedLeave.release()
          yield* Fiber.join(sent)
          expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "late-inner"))).toBeNull()
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              parentInvoke.release()
              nestedLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([
                  { toolCalls: [{ id: "c1", name: "outer", arguments: {} }] },
                  { text: "done" },
                ]),
                tools: toolChain,
              },
              { toolTimeout: (name) => (name === "outer" ? Duration.millis(100) : undefined) },
            ),
          ),
        )

        const hopHookEntered = gate()
        const hopHookStart = gate()
        const hopAEntered = gate()
        const hopAProceed = gate()
        const hopBEntered = gate()
        const hopBProceed = gate()
        const hopWriteHookEntered = gate()
        const hopWriteHookLeave = gate()
        let hopWriteHookState: ThreadState | undefined
        const hopHooks = [
          defineHook({
            hook: "filter_messages",
            id: "hop_root",
            execute: async (state, messages) => {
              hopHookEntered.release()
              await hopHookStart.opened
              await state.invokeTool("hop_a", {})
              return messages
            },
          }),
          defineHook({
            hook: "before_create_message",
            id: "hop_leaf_hook",
            execute: async (state, message) => {
              if (message.content === "leaf-write") {
                hopWriteHookState = state
                hopWriteHookEntered.release()
                await hopWriteHookLeave.opened
              }
              return message
            },
          }),
        ]
        const hopTools = {
          hop_a: defineTool({
            description: "Hop A",
            execute: async (state: ThreadState) => {
              hopAEntered.release()
              await hopAProceed.opened
              return await state.invokeTool("hop_b", {})
            },
          }),
          hop_b: defineTool({
            description: "Hop B",
            execute: async (state: ThreadState) => {
              hopBEntered.release()
              await hopBProceed.opened
              await state.injectMessage({ role: "user", content: "leaf-write" }).catch(() => undefined)
              return ok("leaf")
            },
          }),
        }
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(hopHookEntered)
          yield* TestClock.adjust("20 millis")
          hopHookStart.release()
          yield* waitFor(hopAEntered)
          yield* TestClock.adjust("20 millis")
          hopAProceed.release()
          yield* waitFor(hopBEntered)
          yield* TestClock.adjust("20 millis")
          hopBProceed.release()
          yield* waitFor(hopWriteHookEntered)
          yield* TestClock.adjust("40 millis")
          expect(yield* Effect.promise(() => attempt(() => hopWriteHookState?.setValue("late-leaf", true)))).toBe(
            "HookExpired",
          )
          hopWriteHookLeave.release()
          yield* Fiber.join(sent)
          expect((yield* storedMessages(thread.id)).messages.some((m) => m.content === "leaf-write")).toBe(false)
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              hopHookStart.release()
              hopAProceed.release()
              hopBProceed.release()
              hopWriteHookLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([{ text: "done" }]),
                tools: hopTools,
                hooks: hopHooks,
                prompt: { hooks: ["hop_root", "hop_leaf_hook"] },
              },
              { hookTimeout: Duration.millis(100) },
            ),
          ),
        )

        const atRestHookEntered = gate()
        const atRestHookStart = gate()
        const atRestToolEntered = gate()
        const atRestToolLeave = gate()
        let atRestToolState: ThreadState | undefined
        const atRestHook = defineHook({
          hook: "after_thread_created",
          id: "rest_invoke_hook",
          execute: async (state) => {
            atRestHookEntered.release()
            await atRestHookStart.opened
            await state.invokeTool("direct_child", {})
          },
        })
        const directChild = defineTool({
          description: "Direct child tool",
          execute: async (state: ThreadState) => {
            atRestToolState = state
            atRestToolEntered.release()
            await atRestToolLeave.opened
            return ok("late-direct")
          },
        })
        yield* Effect.gen(function* () {
          const creating = yield* Effect.forkChild(createThread("assistant"))
          yield* waitFor(atRestHookEntered)
          yield* TestClock.adjust("50 millis")
          atRestHookStart.release()
          yield* waitFor(atRestToolEntered)
          yield* TestClock.adjust("50 millis")
          expect(yield* Effect.promise(() => attempt(() => atRestToolState?.setValue("late-direct", true)))).toBe(
            "HandleExpired",
          )
          atRestToolLeave.release()
          const thread = yield* Fiber.join(creating)
          expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "late-direct"))).toBeNull()
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              atRestHookStart.release()
              atRestToolLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([]),
                tools: { direct_child: directChild },
                hooks: [atRestHook],
                agent: { hooks: ["rest_invoke_hook"] },
              },
              { hookTimeout: Duration.millis(100) },
            ),
          ),
        )
      }),
  )

  it.effect(
    "rule 4: shorter child timeout expires the child at its own limit while the parent continues within its remaining budget",
    () =>
      Effect.gen(function* () {
        const hookEntered = gate()
        const hookInvoke = gate()
        const fastChildEntered = gate()
        const fastChildLeave = gate()
        let fastChildState: ThreadState | undefined
        let hookSawChild: ToolResult | undefined

        const hook = defineHook({
          hook: "filter_messages",
          id: "patient_hook",
          execute: async (state, messages) => {
            hookEntered.release()
            await hookInvoke.opened
            hookSawChild = await state.invokeTool("short_child", {})
            await state.setValue("hook-survived", hookSawChild.status)
            return messages
          },
        })
        const shortChild = defineTool({
          description: "Times out quickly",
          execute: async (state: ThreadState) => {
            fastChildState = state
            fastChildEntered.release()
            await fastChildLeave.opened
            return ok("too-late")
          },
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(hookEntered)
          yield* TestClock.adjust("10 millis")
          hookInvoke.release()
          yield* waitFor(fastChildEntered)
          yield* TestClock.adjust("20 millis")
          expect(yield* Effect.promise(() => attempt(() => fastChildState?.setValue("late-child", true)))).toBe(
            "HandleExpired",
          )
          fastChildLeave.release()
          const delivery = yield* Fiber.join(sent)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(hookSawChild?.status).toBe("error")
          expect(hookSawChild?.error).toBe("Tool short_child timed out after 20ms")
          expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "hook-survived"))).toBe("error")
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              hookInvoke.release()
              fastChildLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([{ text: "done" }]),
                tools: { short_child: shortChild },
                hooks: [hook],
                prompt: { hooks: ["patient_hook"] },
              },
              {
                hookTimeout: Duration.millis(100),
                toolTimeout: (name) => (name === "short_child" ? Duration.millis(20) : undefined),
              },
            ),
          ),
        )

        const parentToolEntered = gate()
        const parentToolWrite = gate()
        const slowHookEntered = gate()
        const slowHookLeave = gate()
        let parentCaught = ""
        const parentTool = defineTool({
          description: "Survives shorter hook timeout",
          execute: async (state: ThreadState) => {
            parentToolEntered.release()
            await parentToolWrite.opened
            parentCaught = await attempt(() => state.injectMessage({ role: "user", content: "stall-hook" }))
            await state.setValue("tool-survived-hook-timeout", true)
            return ok("parent-recovered")
          },
        })
        const stallingHook = defineHook({
          hook: "before_create_message",
          id: "short_hook",
          execute: async (_state, message) => {
            if (message.content === "stall-hook") {
              slowHookEntered.release()
              await slowHookLeave.opened
            }
            return message
          },
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
          yield* waitFor(parentToolEntered)
          yield* TestClock.adjust("10 millis")
          parentToolWrite.release()
          yield* waitFor(slowHookEntered)
          yield* TestClock.adjust("30 millis")
          slowHookLeave.release()
          const delivery = yield* Fiber.join(sent)
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(parentCaught).toBe("HookFailed")
          expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "tool-survived-hook-timeout"))).toBe(true)
          expect((yield* storedMessages(thread.id)).messages.find((m) => m.role === "tool")?.content).toBe(
            "parent-recovered",
          )
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              parentToolWrite.release()
              slowHookLeave.release()
            }),
          ),
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([
                  { toolCalls: [{ id: "c1", name: "parent_tool", arguments: {} }] },
                  { text: "done" },
                ]),
                tools: { parent_tool: parentTool },
                hooks: [stallingHook],
                prompt: { hooks: ["short_hook"] },
              },
              { hookTimeout: Duration.millis(30), toolTimeout: () => Duration.millis(200) },
            ),
          ),
        )
      }),
  )

  it.effect(
    "rule 5: refuses to enter child hook or child tool user code when the parent deadline has already elapsed",
    () =>
      Effect.gen(function* () {
        const baseClock = yield* Clock.Clock
        let monoOffsetNanos = 0n
        const controllableClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
          currentTimeMillis: baseClock.currentTimeMillis,
          currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
          currentTimeNanos: baseClock.currentTimeNanos,
          monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe() + monoOffsetNanos,
          monotonicTimeNanos: Effect.sync(() => baseClock.monotonicTimeNanosUnsafe() + monoOffsetNanos),
          sleep: (duration) => baseClock.sleep(duration),
        }

        let childToolEntered = 0
        let childHookEntered = 0
        let toolOutcome = ""
        let hookOutcome = ""

        const childTool = defineTool({
          description: "Must not be entered",
          execute: async () => {
            childToolEntered += 1
            return ok("entered")
          },
        })
        const parentTool = defineTool({
          description: "Overruns deadline synchronously then invokes child and write",
          execute: async (state: ThreadState) => {
            monoOffsetNanos += 60_000_000n
            toolOutcome = await attempt(() => state.invokeTool("child", {}))
            hookOutcome = await attempt(() => state.injectMessage({ role: "user", content: "never-enter-hook" }))
            return ok("late")
          },
        })
        const childHook = defineHook({
          hook: "before_create_message",
          id: "must_not_enter",
          execute: async (_state, message) => {
            if (message.content === "never-enter-hook") {
              childHookEntered += 1
            }
            return message
          },
        })

        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(childToolEntered).toBe(0)
          expect(childHookEntered).toBe(0)
          expect(toolOutcome).toBe("HandleExpired")
          expect(hookOutcome).toBe("HandleExpired")
        }).pipe(
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([
                  { toolCalls: [{ id: "c1", name: "parent", arguments: {} }] },
                  { text: "done" },
                ]),
                tools: { parent: parentTool, child: childTool },
                hooks: [childHook],
                prompt: { hooks: ["must_not_enter"] },
              },
              { hookTimeout: Duration.millis(50), toolTimeout: () => Duration.millis(50) },
            ),
          ),
          Effect.provideService(Clock.Clock, controllableClock),
        )

        let hookChildToolEntered = 0
        let hookChildCreateEntered = 0
        let hookChildToolOutcome = ""
        let hookChildWriteOutcome = ""
        const elapsedOuterHook = defineHook({
          hook: "filter_messages",
          id: "elapsed_outer_hook",
          execute: async (state, messages) => {
            monoOffsetNanos += 60_000_000n
            hookChildToolOutcome = await attempt(() => state.invokeTool("hook_child", {}))
            hookChildWriteOutcome = await attempt(() =>
              state.injectMessage({ role: "user", content: "never-enter-from-hook" }),
            )
            return messages
          },
        })
        const hookChildCreate = defineHook({
          hook: "before_create_message",
          id: "hook_child_create",
          execute: async (_state, message) => {
            if (message.content === "never-enter-from-hook") {
              hookChildCreateEntered += 1
            }
            return message
          },
        })
        const hookChildTool = defineTool({
          description: "Must not be entered from elapsed hook",
          execute: async () => {
            hookChildToolEntered += 1
            return ok("entered")
          },
        })
        yield* Effect.gen(function* () {
          const thread = yield* createThread("assistant")
          const delivery = yield* sendMessage(thread.id, "go")
          expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
          expect(hookChildToolEntered).toBe(0)
          expect(hookChildCreateEntered).toBe(0)
          expect(["HookExpired", "HandleExpired"]).toContain(hookChildToolOutcome)
          expect(["HookExpired", "HandleExpired", "HookFailed"]).toContain(hookChildWriteOutcome)
        }).pipe(
          Effect.provide(
            makeFixture(
              {
                provider: new ScriptedProvider([{ text: "done" }]),
                tools: { hook_child: hookChildTool },
                hooks: [elapsedOuterHook, hookChildCreate],
                prompt: { hooks: ["elapsed_outer_hook", "hook_child_create"] },
              },
              { hookTimeout: Duration.millis(50) },
            ),
          ),
          Effect.provideService(Clock.Clock, controllableClock),
        )
      }),
  )

  it.effect("rule 7: re-checks monotonic deadline after synchronous return validation and result getter reads", () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock
      let monoOffsetNanos = 0n
      const controllableClock: Clock.Clock = {
        ...baseClock,
        currentTimeMillisUnsafe: () => baseClock.currentTimeMillisUnsafe(),
        currentTimeMillis: baseClock.currentTimeMillis,
        currentTimeNanosUnsafe: () => baseClock.currentTimeNanosUnsafe(),
        currentTimeNanos: baseClock.currentTimeNanos,
        monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe() + monoOffsetNanos,
        monotonicTimeNanos: Effect.sync(() => baseClock.monotonicTimeNanosUnsafe() + monoOffsetNanos),
        sleep: (duration) => baseClock.sleep(duration),
      }

      const logs: string[] = []
      let hookState: ThreadState | undefined
      const slowGetterHook = defineHook({
        hook: "before_create_message",
        id: "slow_getter_hook",
        execute: async (state, message) => {
          if (message.role !== "assistant") {
            return message
          }
          hookState = state
          return Object.defineProperty({ ...message }, "content", {
            enumerable: true,
            get: () => {
              monoOffsetNanos += 60_000_000n
              return "overtime-getter-content"
            },
          }) as Message
        },
      })
      let toolState: ThreadState | undefined
      const slowGetterTool = defineTool({
        description: "Returns a result whose getter pushes past the tool deadline",
        execute: async (state: ThreadState) => {
          toolState = state
          return Object.defineProperty({ status: "success" as const }, "result", {
            enumerable: true,
            get: () => {
              monoOffsetNanos += 60_000_000n
              return "overtime-tool-result"
            },
          }) as ToolResult
        },
      })

      const nested = defineTool({
        description: "Reads nested result fields under the tool deadline",
        execute: async () => ({
          status: "error" as const,
          error_data: {
            get label() {
              monoOffsetNanos += 60_000_000n
              return "sample"
            },
          },
        }),
      })
      const attachment = defineTool({
        description: "Reads attachment fields under the tool deadline",
        execute: async () => ({
          status: "success" as const,
          attachments: [
            {
              type: "file" as const,
              id: "f",
              path: "/f",
              name: "sample",
              mimeType: "text/plain",
              get size() {
                monoOffsetNanos += 60_000_000n
                return 1
              },
            },
          ],
        }),
      })
      yield* Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const delivery = yield* sendMessage(thread.id, "go")
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response", steps: 2 })

        const stored = (yield* storedMessages(thread.id)).messages
        const toolRows = stored.filter((m) => m.role === "tool")
        expect(toolRows.map((row) => [row.tool_status, row.content])).toStrictEqual(
          ["slow_getter", "nested", "attachment"].map((name) => ["error", `Tool ${name} timed out after 50ms`]),
        )

        const asstRow = stored.find((m) => m.role === "assistant" && m.content !== null)
        expect(asstRow?.content).toBe("done")
        expect(logs.join("\n")).toContain("Hook slow_getter_hook (before_create_message")
        expect(logs.join("\n")).toContain("did not settle within")
        expect(yield* Effect.promise(() => attempt(() => hookState?.setValue("late-h", true)))).toBe("HookExpired")
        expect(yield* Effect.promise(() => attempt(() => toolState?.setValue("late-t", true)))).toBe("HandleExpired")
      }).pipe(
        Effect.provide(
          makeFixture(
            {
              provider: new ScriptedProvider([
                {
                  toolCalls: ["slow_getter", "nested", "attachment"].map((name) => ({ id: name, name, arguments: {} })),
                },
                { text: "done" },
              ]),
              tools: { slow_getter: slowGetterTool, nested, attachment },
              hooks: [slowGetterHook],
              prompt: { hooks: ["slow_getter_hook"] },
            },
            { hookTimeout: Duration.millis(50), toolTimeout: () => Duration.millis(50), logs },
          ),
        ),
        Effect.provideService(Clock.Clock, controllableClock),
      )
    }),
  )

  it.effect("rule 7: a result read that reaches the deadline exactly counts as timed out", () =>
    Effect.gen(function* () {
      const baseClock = yield* Clock.Clock
      let monoOffsetNanos = 0n
      const controllableClock: Clock.Clock = {
        ...baseClock,
        monotonicTimeNanosUnsafe: () => baseClock.monotonicTimeNanosUnsafe() + monoOffsetNanos,
        monotonicTimeNanos: Effect.sync(() => baseClock.monotonicTimeNanosUnsafe() + monoOffsetNanos),
      }
      let toolState: ThreadState | undefined
      const exact = defineTool({
        description: "Returns a result whose getter lands exactly on the tool deadline",
        execute: async (state: ThreadState) => {
          toolState = state
          return Object.defineProperty({ status: "success" as const }, "result", {
            enumerable: true,
            get: () => {
              monoOffsetNanos += 50_000_000n
              return "at-deadline"
            },
          }) as ToolResult
        },
      })
      yield* Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        yield* sendMessage(thread.id, "go")
        const tool = (yield* storedMessages(thread.id)).messages.find((m) => m.role === "tool")
        expect([tool?.tool_status, tool?.content]).toStrictEqual(["error", "Tool exact timed out after 50ms"])
        expect(yield* Effect.promise(() => attempt(() => toolState?.setValue("at-deadline", true)))).toBe(
          "HandleExpired",
        )
      }).pipe(
        Effect.provide(
          makeFixture(
            {
              provider: new ScriptedProvider([
                { toolCalls: [{ id: "exact", name: "exact", arguments: {} }] },
                { text: "done" },
              ]),
              tools: { exact },
            },
            { toolTimeout: () => Duration.millis(50) },
          ),
        ),
        Effect.provideService(Clock.Clock, controllableClock),
      )
    }),
  )

  it.effect("rule 8: sequential writes inside a hook have no write-count cap within the deadline", () => {
    let ran = false
    const hook = defineHook({
      hook: "filter_messages",
      id: "many_sequential_writes",
      execute: async (state, messages) => {
        if (!ran) {
          ran = true
          for (let i = 1; i <= 25; i++) {
            await state.injectMessage({ role: "user", content: `seq-${i}` })
            await state.setValue(`k-${i}`, i)
          }
        }
        return messages
      },
    })
    const live = makeFixture(
      {
        provider: new ScriptedProvider([{ text: "done" }]),
        hooks: [hook],
        prompt: { hooks: ["many_sequential_writes"] },
      },
      { hookTimeout: Duration.seconds(10) },
    )
    return Effect.gen(function* () {
      const thread = yield* createThread("assistant")
      const delivery = yield* sendMessage(thread.id, "go")
      expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
      const stored = (yield* storedMessages(thread.id)).messages
      expect(stored.filter((m) => m.content?.startsWith("seq-"))).toHaveLength(25)
      expect(yield* ThreadStore.use((s) => s.getValue(thread.id, "k-25"))).toBe(25)
    }).pipe(Effect.provide(live))
  })

  it.effect(
    "rule 9: work admitted through queueMessage or queueTool does not inherit the enqueuing hook or tool deadline when drained later",
    () => {
      const slowQueuedEntered = gate()
      const slowQueuedLeave = gate()
      let queuedByHook = false

      const hooks = [
        defineHook({
          hook: "filter_messages",
          id: "enqueue_from_hook",
          execute: async (state, messages) => {
            if (!queuedByHook) {
              queuedByHook = true
              await state.queueMessage({ role: "user", content: "queued-by-short-hook" })
            }
            return messages
          },
        }),
      ]
      const tools = {
        enqueuer: defineTool({
          description: "Queues a slower tool under a tight deadline",
          execute: async (state: ThreadState) => {
            state.queueTool("slow_queued", {})
            return ok("enqueued")
          },
        }),
        slow_queued: defineTool({
          description: "Runs well past the enqueuer's 20ms timeout",
          execute: async () => {
            slowQueuedEntered.release()
            await slowQueuedLeave.opened
            return ok("queued-tool-succeeded")
          },
        }),
      }
      const steps: ScriptStep[] = [
        { toolCalls: [{ id: "c1", name: "enqueuer", arguments: {} }] },
        { text: "done-after-queue" },
      ]
      const live = makeFixture(
        {
          provider: new ScriptedProvider(steps),
          tools,
          hooks,
          prompt: { hooks: ["enqueue_from_hook"] },
        },
        {
          hookTimeout: Duration.millis(20),
          toolTimeout: (name) => (name === "enqueuer" ? Duration.millis(20) : undefined),
        },
      )
      return Effect.gen(function* () {
        const thread = yield* createThread("assistant")
        const sent = yield* Effect.forkChild(sendMessage(thread.id, "go"))
        yield* waitFor(slowQueuedEntered)
        yield* TestClock.adjust("100 millis")
        slowQueuedLeave.release()
        const delivery = yield* Fiber.join(sent)
        yield* (yield* ThreadSupervisor).settled(thread.id)
        expect(delivery.outcome).toMatchObject({ status: "idle", reason: "stop_on_response" })
        const stored = (yield* storedMessages(thread.id)).messages
        expect(stored.some((m) => m.content === "queued-by-short-hook")).toBe(true)
        expect(stored.some((m) => m.role === "tool" && m.content === "queued-tool-succeeded")).toBe(true)
      }).pipe(Effect.ensuring(Effect.sync(slowQueuedLeave.release)), Effect.provide(live))
    },
  )
})
