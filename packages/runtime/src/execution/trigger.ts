import { Effect, Result } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { validatedArguments } from "#runtime/execution/assemble.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import { observeHooks } from "#runtime/execution/hooks.ts"
import { spawnImmediate, startImmediate } from "#runtime/execution/immediate.ts"
import type { Spawned } from "#runtime/execution/immediate.ts"
import { rootParentHooks } from "#runtime/execution/parent-hooks.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { isLoaded, lookup, lookupRaw, SetupError } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import { toPlainObject } from "#runtime/store/json.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// The ThreadState an endpoint or another caller outside an execution sees.
export const stateAtRest = (threadId: string) =>
  Effect.gen(function* stateAtRest() {
    const store = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    return (yield* atRest(yield* store.getThread(threadId), supervisor.control(threadId), { learn: true })).state
  })

// Hooks section 1.1: after_thread_created runs after the thread exists and before any message reaches it.
export const createThread = (
  agentId: string,
  options?: Set<string> | { readonly secrets?: Set<string>; readonly arguments?: Readonly<Record<string, unknown>> },
  reportCreated?: (id: string) => Effect.Effect<void>
) =>
  Effect.gen(function* createThread() {
    const store = yield* ThreadStore
    const secrets = options instanceof Set ? options : options?.secrets
    const input = options instanceof Set || options?.arguments === undefined ? {} : options.arguments
    const parsed = toPlainObject(input)
    if (Result.isFailure(parsed)) {
      return yield* new SetupError({ message: "Thread arguments must be a plain JSON object" })
    }
    const args = parsed.success
    const rawAgent = yield* lookupRaw("agent", agentId, undefined)
    if (!rawAgent && (yield* Registry).resolve("agent", agentId, { type: "global" })._tag === "Hidden") {
      return yield* new SetupError({ message: `Agent ${agentId} is private to its package` })
    }
    if (rawAgent && !isLoaded(rawAgent, "agent")) {
      return yield* new SetupError({ message: `Agent ${agentId} is not a valid agent definition` })
    }
    const agent = rawAgent
    if (agent?.value.sideA?.prompt) {
      const prompt = yield* lookup("prompt", agent.value.sideA.prompt, agent)
      if (prompt) {
        yield* validatedArguments(prompt, args)
      }
    }
    // Rules 61 and 63: the immediate tree commits with the root, and starts after the root's own hook. Its fields redact
    // what the caller and the registry classify (review finding 6).
    const known = newSecrets(new Set(secrets))
    if (agent !== undefined) {
      yield* learnRegistrySecrets(known)
    }
    const spawned: Spawned[] = []
    const spawn = (sql: SqlClient, id: string) =>
      agent === undefined
        ? Effect.void
        : Effect.map(
            spawnImmediate(sql, {
              id,
              agent,
              env: [],
              ancestors: [agent.qualifiedName],
              known: known.values,
              caller: new Set(secrets),
            }),
            (tree) => {
              spawned.push(...tree)
            }
          )
    return yield* Effect.acquireUseRelease(
      store.createThread({ agentId, arguments: args }, spawn),
      (thread) =>
        Effect.gen(function* createThread() {
          const control = (yield* ThreadSupervisor).control(thread.id)
          const hooks = yield* rootParentHooks(thread, control, agent, secrets)
          yield* observeHooks(hooks, "after_thread_created", [])
          yield* startImmediate(hooks, control, thread.id, spawned)
          return thread
        }),
      (thread) => reportCreated?.(thread.id) ?? Effect.void
    )
  })

// Runtime section 2: a message from the human side starts an execution of the prompt side, or enters the running one
// before its next model call. Either way it goes through the queue, so it is durable when it is accepted, and the
// execution stores it with the agent's hooks at its next drain.
export const sendMessage = (threadId: string, content: string, options: ExecutionOptions = {}) =>
  Effect.gen(function* sendMessage() {
    const supervisor = yield* ThreadSupervisor
    return yield* supervisor.send(threadId, content, options)
  })
