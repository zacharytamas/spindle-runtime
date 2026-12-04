import { Effect } from "effect"
import type { Execution, ExecutionWork } from "#runtime/execution/Execution.ts"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import { makeHistory } from "#runtime/execution/history.ts"
import { strictHooks } from "#runtime/execution/hooks.ts"
import { announceImmediate } from "#runtime/execution/immediate.ts"
import { initialParentHooks } from "#runtime/execution/parent-hooks.ts"
import { declaredSides, learnSideSecrets } from "#runtime/execution/prepare-sides.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import type { ExecutionOptions } from "#runtime/execution/step.ts"
import type { ThreadControl } from "#runtime/execution/thread-state.ts"
import { makeToolScope } from "#runtime/execution/tool-scope.ts"
import { loadAgent, SetupError } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import type { Chain, WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { SubagentStore } from "#runtime/store/SubagentStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// What the supervisor adds to a child's run: its initialization before the first take, and its output's label.
// Ownership decision 7: a child's first run runs after_thread_created under its own flow, then after_subagent_created for
// its immediate children (R2), then records it. Inside a direct call at rest they write under the call's chain (rule 27),
// so they stop when the caller's handle ends.
const initialize = Effect.fnUntraced(function* (
  threadId: string,
  run: Execution,
  control: ThreadControl,
  options: ExecutionOptions,
  chain: Chain | undefined,
) {
  const thread = yield* (yield* ThreadStore).getThread(threadId)
  if (thread.parentId === null || thread.initializedAt !== null) return
  run.servesStart()
  const agent = yield* loadAgent(thread.agentId, true)
  // Design note rule C6: initialization redacts with its run's one set.
  const known = newSecrets(run.secrets)
  yield* learnRegistrySecrets(known)
  const flow: WriteOrigin = { kind: "flow", flowId: run.flowId }
  // A stored text value that the child's sides declare secret is learned before the hook runs, as classify does, with no
  // side prepared, so setup validation still comes after initialization.
  const stored = yield* loadThreadSecrets(threadId, known, flow)
  yield* Effect.ignore(learnSideSecrets(yield* declaredSides(agent), stored, agent))
  const secrets = yield* loadThreadSecrets(threadId, stored, flow)
  // Narrow recheck: a close the hook requests settles with the names this initialization declared secret.
  run.declare(secrets.names)
  const services = yield* Effect.context<Registry | Stores>()
  const base = { thread, control, run, services, history: makeHistory(threadId), context: run.context, secrets, chain }
  const { hooks } = yield* makeToolScope(
    base,
    { kind: "agent", agent },
    yield* initialParentHooks(agent, secrets, threadId),
    options,
  )
  yield* strictHooks(hooks, "after_thread_created", []).pipe(
    Effect.mapError((error) => new SetupError({ message: error.message })),
  )
  yield* announceImmediate(hooks, threadId)
  const origin: WriteOrigin = chain?.length
    ? { kind: "handle", flowId: run.flowId, terminated: null, expired: () => false, chain }
    : { kind: "flow", flowId: run.flowId }
  yield* (yield* RunStore).markInitialized(threadId, origin)
})

type Prepare = (
  threadId: string,
  run: Execution,
  control: ThreadControl,
  options: ExecutionOptions,
) => Effect.Effect<ExecutionWork>

export const withInitialization =
  (prepare: Prepare, chain?: Chain): Prepare =>
  (threadId, run, control, options) =>
    Effect.map(prepare(threadId, run, control, options), (work) => ({
      ...work,
      advance: Effect.andThen(initialize(threadId, run, control, options, chain), work.advance),
    }))

const bases = new WeakMap<NonNullable<ExecutionOptions["observe"]>, NonNullable<ExecutionOptions["observe"]>>()

const unlabelled = <O extends ExecutionOptions>(settings: O) => settings

// Brief answer 7: a command prints a child's messages after its thread name. The label replaces any label of the
// settings it came from, so a grandchild is named as itself.
const labelWith =
  (label: string) =>
  <O extends ExecutionOptions>(settings: O): O => {
    const given = settings.observe
    if (given === undefined) return settings
    const observe = bases.get(given) ?? given
    const labelled: NonNullable<ExecutionOptions["observe"]> = (event) =>
      observe(
        event.type === "message" && event.message.role !== "tool" && event.message.content
          ? { ...event, message: { ...event.message, content: label + event.message.content } }
          : event,
      )
    bases.set(labelled, observe)
    return { ...settings, observe: labelled }
  }

// Reads the run's label from the store and returns the step that applies it, so a claim can label the settings it
// selects as it commits, with no read between them (design note rule C2, review finding 7).
export const outputLabel = (threadId: string) =>
  Effect.gen(function* () {
    const thread = yield* (yield* ThreadStore).getThread(threadId)
    const row = thread.parentId === null ? undefined : yield* (yield* SubagentStore).get(thread.parentId, threadId)
    return row === undefined ? unlabelled : labelWith(`[${row.thread_name}] `)
  }).pipe(Effect.orElseSucceed(() => unlabelled))
