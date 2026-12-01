import { Effect } from "effect"
import { validatedArguments } from "#runtime/execution/assemble.ts"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import { agentHooks, type HookScope, type HookSet, observeHooks } from "#runtime/execution/hooks.ts"
import { handoffEntryEnv, prepareSides } from "#runtime/execution/prepare-sides.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { hasImmediate, immediateRefusal } from "#runtime/execution/subagents.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { makeThreadState, type ThreadControl } from "#runtime/execution/thread-state.ts"
import { assignedAgent, lookup, SetupError } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { toJson } from "#runtime/store/json.ts"
import type { Chain, Thread } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Hooks section 1.3 and Execution State section 1: an operation at rest has no active prompt, so the agent's hooks
// apply, and state.execution is null. A state that writes text for user code learns the turn's secrets first.
const atRest = (
  thread: Thread,
  control: ThreadControl,
  options: {
    readonly learn: boolean
    readonly secrets?: Set<string>
    readonly chain?: Chain
    readonly source?: string
  },
) =>
  Effect.gen(function* () {
    const services = yield* Effect.context<Registry | Stores>()
    const agent = yield* assignedAgent(thread.agentId)
    const set: HookSet =
      agent === undefined
        ? { source: { kind: "agent", agentName: thread.agentId }, byPosition: new Map() }
        : yield* agentHooks(agent)
    const known = newSecrets(options.secrets)
    const learn = options.learn || set.byPosition.size > 0
    if (learn) yield* learnRegistrySecrets(known)
    const secrets = yield* loadThreadSecrets(thread.id, known)
    if (agent && learn)
      yield* Effect.ignore(
        Effect.flatMap(
          Effect.orElseSucceed(handoffEntryEnv(thread, thread.agentId), () => undefined),
          (env) => prepareSides(agent, secrets, env),
        ),
      )
    const base = {
      thread,
      services,
      execution: undefined,
      scope: { agent: agent?.value.env, toolEntry: undefined, prompt: undefined },
      context: {},
      secrets,
      control,
      chain: options.chain,
      source: options.source,
    }
    const hooks: HookScope = {
      set,
      stateFor: (hook, call) => makeThreadState({ ...base, from: hook.definition, hooks, call }),
    }
    return { hooks, secrets, state: makeThreadState({ ...base, from: agent, hooks }) }
  })

// The ThreadState an endpoint or another caller outside an execution sees.
export const stateAtRest = (threadId: string) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    return (yield* atRest(yield* store.getThread(threadId), supervisor.control(threadId), { learn: true })).state
  })

// Design note rules 26 to 28: a handle on a parent or a child, which acts on its target as an external caller with the
// target's hooks, secrets, and control. Its writes are fenced on the chain of handles it was reached through, and
// source names the thread it was reached from.
export const relayedState = (target: Thread, chain: Chain, control: ThreadControl, source: string) =>
  Effect.map(atRest(target, control, { learn: true, chain, source }), (rest) => rest.state)

// Hooks section 1.1: after_thread_created runs after the thread exists and before any message reaches it.
export const createThread = (
  agentId: string,
  options?: Set<string> | { readonly secrets?: Set<string>; readonly arguments?: Readonly<Record<string, unknown>> },
  reportCreated?: (id: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const secrets = options instanceof Set ? options : options?.secrets
    const input = options instanceof Set || options?.arguments === undefined ? {} : options.arguments
    const encoded = toJson(input)
    if (typeof encoded !== "string" || !encoded.startsWith("{"))
      return yield* new SetupError({ message: "Thread arguments must be a plain JSON object" })
    const args: Record<string, unknown> = JSON.parse(encoded)
    const agent = yield* lookup("agent", agentId, undefined)
    if (!agent && (yield* Registry).resolve("agent", agentId, { type: "global" })._tag === "Hidden")
      return yield* new SetupError({ message: `Agent ${agentId} is private to its package` })
    if (agent && (yield* hasImmediate(agent, newSecrets()))) return yield* new SetupError({ message: immediateRefusal })
    if (agent?.value.sideA?.prompt) {
      const prompt = yield* lookup("prompt", agent.value.sideA.prompt, agent)
      if (prompt) yield* validatedArguments(prompt, args)
    }
    return yield* Effect.acquireUseRelease(
      store.createThread({ agentId, arguments: args }),
      (thread) =>
        Effect.gen(function* () {
          const control = (yield* ThreadSupervisor).control(thread.id)
          const rest = yield* atRest(thread, control, { learn: false, ...(secrets ? { secrets } : {}) })
          yield* observeHooks(rest.hooks, "after_thread_created", [])
          return thread
        }),
      (thread) => reportCreated?.(thread.id) ?? Effect.void,
    )
  })

// Runtime section 2: a message from the human side starts an execution of the prompt side, or enters the running one
// before its next model call. Either way it goes through the queue, so it is durable when it is accepted, and the
// execution stores it with the agent's hooks at its next drain.
export const sendMessage = (threadId: string, content: string, options: ExecutionOptions = {}) =>
  Effect.gen(function* () {
    const supervisor = yield* ThreadSupervisor
    return yield* supervisor.send(threadId, content, options)
  })
