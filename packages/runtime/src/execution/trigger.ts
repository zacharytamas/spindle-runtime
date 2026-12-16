import { Effect, Result } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { validatedArguments } from "#runtime/execution/arguments.ts"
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
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const supervisor = yield* ThreadSupervisor
    return (yield* atRest(yield* store.getThread(threadId), supervisor.control(threadId), { learn: true })).state
  })

export interface RootOptions {
  readonly secrets?: Set<string> | undefined
  readonly arguments?: Readonly<Record<string, unknown>>
  // A host may identify a known field without exposing the schema's error text or input.
  readonly argumentIssue?: (path: readonly PropertyKey[]) => SetupError | undefined
  // Client API design note rule 15 (B9): the caller read the startup fact, which accepted these arguments, so they are
  // stored as given and never validated again.
  readonly admitted?: boolean
  readonly owner?: string | null | undefined
  readonly tags?: readonly string[] | undefined
  readonly env?: Readonly<Record<string, string>> | undefined
  // Server rule 20: a request's monotonic deadline, which ends the root's hooks and expires their handles.
  readonly deadline?: bigint | undefined
}

// The agent a root is created for, after the checks every caller shares, with its arguments validated unless admitted.
const rootAgent = Effect.fnUntraced(function* (agentId: string, args: Record<string, unknown>, options: RootOptions) {
  const rawAgent = yield* lookupRaw("agent", agentId, undefined)
  if (!rawAgent && (yield* Registry).resolve("agent", agentId, { type: "global" })._tag === "Hidden") {
    return yield* new SetupError({ message: `Agent ${agentId} is private to its package` })
  }
  if (rawAgent && !isLoaded(rawAgent, "agent")) {
    return yield* new SetupError({ message: `Agent ${agentId} is not a valid agent definition` })
  }
  const agent = rawAgent
  if (options.admitted !== true && agent?.value.sideA?.prompt) {
    const prompt = yield* lookup("prompt", agent.value.sideA.prompt, agent)
    if (prompt) {
      yield* validatedArguments(prompt, args, { issue: options.argumentIssue })
    }
  }
  return agent
})

// Client API design note rule 14: the one root creation of the CLI and POST threads. Hooks section 1.1:
// after_thread_created runs after the thread exists and before any message reaches it. No run of the root starts.
export const createThread = (
  agentId: string,
  options: Set<string> | RootOptions = {},
  reportCreated?: (id: string) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const store = yield* ThreadStore
    const root: RootOptions = options instanceof Set ? { secrets: options } : options
    const parsed = toPlainObject(root.arguments ?? {})
    if (Result.isFailure(parsed)) {
      return yield* new SetupError({ message: "Thread arguments must be a plain JSON object" })
    }
    const args = parsed.success
    const agent = yield* rootAgent(agentId, args, root)
    // The request's env values are the creator's secrets, so every field and hook of the tree redacts them.
    const env = Object.entries(root.env ?? {})
    const secrets = env.length === 0 ? root.secrets : new Set([...(root.secrets ?? []), ...env.map(([, v]) => v)])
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
              // Rule 14: scoped transfers resolve the root's env rows, which the same transaction wrote. No parent
              // transferred them (M7-3b fix round 1, finding 7).
              env: env.map(([name, value]) => ({ name, value, type: "secret" as const, transfer: false, origin: id })),
              ancestors: [agent.qualifiedName],
              known: known.values,
              caller: new Set(secrets),
            }),
            (tree) => {
              spawned.push(...tree)
            },
          )
    const { owner, tags } = root
    return yield* Effect.acquireUseRelease(
      store.createThread({ agentId, arguments: args, owner, tags, env: root.env, deadline: root.deadline }, spawn),
      (thread) =>
        Effect.gen(function* () {
          const control = (yield* ThreadSupervisor).control(thread.id)
          const hooks = { ...(yield* rootParentHooks(thread, control, agent, secrets)), deadlineNanos: root.deadline }
          yield* observeHooks(hooks, "after_thread_created", [])
          yield* startImmediate(hooks, control, thread.id, spawned)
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
