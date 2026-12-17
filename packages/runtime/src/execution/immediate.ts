import type { AgentDefinition } from "@standardagents/spec"
import { Data, Effect, Predicate } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { declarationsOf } from "#runtime/execution/definition-facts.ts"
import { flagEnabled, hasLearnedOutside, learnFacts, learnRow, lookupEnv, newSecrets } from "#runtime/execution/env.ts"
import type { EnvScope, SecretExemption, Secrets } from "#runtime/execution/env.ts"
import { agentHooks, countHooks, observeHooks } from "#runtime/execution/hooks.ts"
import type { HookScope } from "#runtime/execution/hooks.ts"
import { requireParentHooks } from "#runtime/execution/parent-hooks.ts"
import { promptSecrets } from "#runtime/execution/prepare-sides.ts"
import { redactor, transferMarker, transferRows } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { descriptionOf } from "#runtime/execution/relationships.ts"
import { asTransferred, resolveTransfers } from "#runtime/execution/scoped-env.ts"
import type { Gaps, SubagentEnvRequired, Transfer } from "#runtime/execution/scoped-env.ts"
import { relayFrom } from "#runtime/execution/thread-state.ts"
import type { ThreadControl } from "#runtime/execution/thread-state.ts"
import { lookup, relationshipsOf, SetupError } from "#runtime/execution/turn.ts"
import type { DeclaredTurn, Loaded, Relationship } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { ThreadEnv, ValueNotJson } from "#runtime/store/model.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { insertImmediate, planChild, SubagentStore } from "#runtime/store/SubagentStore.ts"
import type { ChildRows, PlannedChild } from "#runtime/store/SubagentStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Design note section 13: a thread's immediate children are created with it, in its creation's transaction.

// Rule 64 and R2: the definition check refuses an immediate cycle. A caller that skips it is stopped by the ancestors.
class ImmediateCycle extends Data.TaggedError("ImmediateCycle")<{ readonly members: readonly string[] }> {
  override get message() {
    return `Immediate relationships form a cycle, ${this.members.join(" -> ")}, so Spindle created none of them`
  }
}

export type ImmediateRefused =
  | ImmediateCycle
  | SubagentEnvRequired
  | SetupError
  | SqlError
  | ValueNotJson
  | Effect.Error<ReturnType<typeof lookupEnv>>

// A new thread whose immediate children are spawned: its rows so far are only the values its parent transferred, or a
// root's own. known is what the code that created the tree classifies, which no field of the tree shows (review finding
// 6). M7-3b fix round 1, finding 7: each row says whether a parent transferred it, so a root's short secret keeps the
// eight-code-point floor.
interface Parent {
  readonly id: string
  readonly agent: Loaded<AgentDefinition, "agent">
  readonly env: readonly ThreadEnv[]
  readonly ancestors: readonly string[]
  readonly known: ReadonlySet<string>
  // Recheck 2 F6 and Codex P1: independent caller secrets, the manual creator's live set and classified rows, and its
  // agent when transferred.
  readonly caller?: ReadonlySet<string> | undefined
  readonly live?: Set<string>
  readonly named?: readonly ThreadEnv[]
  readonly creatorAgent?: string
  // Server rules 44 to 46: a lifecycle create's graph, and this thread's path of relationship names in it.
  readonly gaps?: Gaps
  readonly path?: readonly string[]
}

export interface Spawned {
  readonly reference: string
  readonly parentId: string
}

type SideConfig = AgentDefinition["sideA"]

// R2: the parent's transfers are seeded before its flags, hints and relationships are read, and its declarations
// classify what it holds as a run would. Design note rule 28: the declarations are its agent's facts, which an
// exemption filters, so the create's transaction derives nothing.
const parentSecrets = Effect.fnUntraced(function* (parent: Parent, exempt?: SecretExemption) {
  const rows = new Map(parent.env.map((row) => [row.name, row]))
  const secrets: Secrets = {
    ...newSecrets(new Set(parent.known), exempt),
    threadEnv: (name) => Effect.succeed(rows.get(name)),
  }
  for (const row of rows.values()) {
    learnRow(secrets, row)
  }
  const { facts } = yield* Registry
  const declared = declarationsOf(facts, { agentId: parent.agent.qualifiedName, handoffEntry: null })
  for (const name of declared.secrets.names) {
    secrets.names.add(name)
  }
  for (const name of declared.secrets.agentText) {
    secrets.agentText.add(name)
  }
  for (const name of declared.secrets.declaredText) {
    secrets.declaredText.add(name)
  }
  learnFacts(secrets.values, declared.learned, exempt)
  return { secrets, sides: declared.sides }
})

// Review finding 8: a side reads with its own prompt's declarations, as that side's run would.
const sideScope = Effect.fnUntraced(function* (
  agent: Loaded<AgentDefinition, "agent">,
  config: SideConfig | undefined,
  sides: readonly DeclaredTurn[],
  shared: Secrets,
) {
  const prompt = typeof config?.prompt === "string" ? yield* lookup("prompt", config.prompt, agent) : undefined
  const turn = sides.find((side) => side.prompt.qualifiedName === prompt?.qualifiedName)
  return {
    scope: { agent: agent.value.env, toolEntry: undefined, prompt: prompt?.value.env } satisfies EnvScope,
    secrets: turn === undefined ? shared : promptSecrets(turn, shared),
  }
})

// Rule 61: an enabled immediate relationship's agent, or nothing for one that is not immediate or is switched off.
const immediateAgent = Effect.fnUntraced(function* (
  parent: Parent,
  { name, declared }: Relationship,
  scope: EnvScope,
  secrets: Secrets,
) {
  if (!declared.immediate) {
    return undefined
  }
  if (typeof declared.optional === "string" && !(yield* flagEnabled(scope, declared.optional, secrets))) {
    return undefined
  }
  const agent = yield* lookup("agent", declared.agent, parent.agent)
  if (agent === undefined) {
    return yield* new SetupError({
      message: `Immediate relationship ${name} of ${parent.agent.qualifiedName} names ${declared.agent}, which is not defined`,
    })
  }
  if (parent.ancestors.includes(agent.qualifiedName)) {
    return yield* new ImmediateCycle({ members: [...parent.ancestors, agent.qualifiedName] })
  }
  return agent
})

// Decision D4, recheck 2 F6, and Codex P1: a promoted value shows itself, but not a value that any independent source
// classifies (caller secrets, historical/rotated run secrets, rows or transfers of another name or value, or any
// definition outside the transfer path).
const independentOf = Effect.fnUntraced(function* (
  parent: Parent,
  variable: string,
  found: { readonly value: string; readonly secret: boolean; readonly fromInstance: boolean },
  transfers: readonly Transfer[],
) {
  const rows = [...(parent.named ?? []), ...parent.env, ...asTransferred(transfers)]
  const exempt: SecretExemption = { name: variable, value: found.value, fromInstance: found.fromInstance }
  const exemptAgents = new Set(parent.ancestors)
  if (
    parent.creatorAgent !== undefined &&
    someIndex(parent.env, (row) => row.name === variable && row.value === found.value)
  ) {
    exemptAgents.add(parent.creatorAgent)
  }
  const other = rows
    .filter((row) => row.name !== variable || row.value !== found.value)
    .flatMap((row) => (row.transfer ? transferRows([row]) : [row.value]))
  // M7 design note rule 19: the promoted pair's own marker is the transfer this field shows. Any other name's is not.
  const promoted = transferMarker(variable, found.value)
  const historical = [...parent.known].filter(
    (value) =>
      value !== promoted &&
      (value !== found.value ||
        !found.secret ||
        (parent.live !== undefined && hasLearnedOutside(parent.live, variable, value, found.fromInstance))),
  )
  const independent = newSecrets(new Set([...(parent.caller ?? []), ...historical, ...other]), exempt)
  yield* learnRegistrySecrets(independent, exemptAgents)
  return (yield* parentSecrets({ ...parent, known: independent.values }, exempt)).secrets.values
})

// Rule 62 and decision D4: nameEnv and descriptionEnv show their values, and every other field redacts the parent's
// known secrets and every transferred value.
const childRows = Effect.fnUntraced(function* (
  { name, declared }: Relationship,
  child: Loaded<AgentDefinition, "agent">,
  { scope, secrets, side }: { readonly scope: EnvScope; readonly secrets: Secrets; readonly side: "a" | "b" },
  parent: Parent,
) {
  const at = parent.gaps && {
    gaps: parent.gaps,
    path: [...(parent.path ?? []), name],
    side,
    target: child.qualifiedName,
  }
  const transfers = yield* resolveTransfers(name, declared, scope, secrets, parent.id, at)
  const form = Predicate.isObject(declared.immediate) ? declared.immediate : {}
  const all = new Set([...secrets.values, ...transferRows(transfers)])
  // Fix round 1, F4: a value a bootstrap POST supplied is a credential at any length, never a display value.
  const posted = new Set(parent.gaps?.values.values())
  const promoted = Effect.fnUntraced(function* (variable: string | undefined) {
    if (variable === undefined) {
      return undefined
    }
    const found = yield* lookupEnv(scope, variable, secrets)
    if (found === undefined || posted.has(found.value)) {
      return undefined
    }
    return redactor(new Set([...(yield* independentOf(parent, variable, found, transfers)), ...posted]))(found.value)
  })
  const threadName = yield* promoted(form.nameEnv)
  const description = yield* promoted(form.descriptionEnv)
  const redact = redactor(all)
  return {
    relationship: name,
    agentId: child.qualifiedName,
    title: typeof child.value.title === "string" ? redact(child.value.title) : null,
    description: description ?? redact(descriptionOf(declared, child)),
    blocking: declared.blocking === true ? 1 : 0,
    threadName: threadName ?? redact(name),
    parentCommunication: declared.parentCommunication ?? "implicit",
    creationArguments: {},
    transfers,
  } satisfies Omit<ChildRows, "side">
})

// Rules 61 to 63 include hidden and handler-owned relationships in declaration order, side A then B, one group per
// parent. Allocating references here keeps transfer origins stable when the store inserts the tree depth first.
export const planImmediate = (parent: Parent): Effect.Effect<readonly PlannedChild[], ImmediateRefused, Registry> =>
  Effect.gen(function* () {
    const { secrets: shared, sides } = yield* parentSecrets(parent)
    const spawnGroupId = crypto.randomUUID()
    const spawned: PlannedChild[] = []
    // Fix rule F3: the thread's own hooks are part of its birth set, so they resolve in this transaction too.
    yield* agentHooks(parent.agent)
    for (const side of ["a", "b"] as const) {
      const config = side === "a" ? parent.agent.value.sideA : parent.agent.value.sideB
      const { scope, secrets } = yield* sideScope(parent.agent, config, sides, shared)
      yield* requireParentHooks(parent.agent, config, scope, secrets)
      for (const relationship of relationshipsOf(config)) {
        const agent = yield* immediateAgent(parent, relationship, scope, secrets)
        if (agent === undefined) {
          continue
        }
        const rows = yield* childRows(relationship, agent, { scope, secrets, side }, parent)
        const planned = yield* planChild(parent.id, { ...rows, side, spawnGroupId })
        const ancestors = [...parent.ancestors, agent.qualifiedName]
        const known = new Set([...shared.values, ...rows.transfers.map((row) => row.value)])
        const named = [...(parent.named ?? []), ...parent.env]
        const below = yield* planImmediate({
          ...parent,
          id: planned.reference,
          agent,
          env: asTransferred(rows.transfers),
          ancestors,
          known,
          named,
          path: [...(parent.path ?? []), relationship.name],
        })
        spawned.push(planned, ...below)
      }
    }
    return spawned
  })

export const spawnImmediate = (sql: SqlClient, parent: Parent) =>
  Effect.gen(function* () {
    const tree = yield* planImmediate(parent)
    yield* insertImmediate(sql, tree)
    return tree.map(({ reference, parentId }) => ({ reference, parentId }))
  })

// Rule 19 and R2: an owner's after_subagent_created hooks see each new child through a handle that ends with the hook.
// They run after the commit, outside the write lock, and a failure leaves the children as they are. Fix rule F1: a
// refused composition is the owner's failure, so it propagates, and an initialization that meets one does not finish.
export const announceChildren = Effect.fnUntraced(
  function* (hooks: HookScope, references: readonly string[]) {
    if (countHooks(hooks, "after_subagent_created") === 0) {
      return
    }
    const services = yield* Effect.context<Registry | Stores>()
    for (const reference of references) {
      const target = yield* (yield* ThreadStore).getThread(reference)
      yield* observeHooks(hooks, "after_subagent_created", [], {
        argsFor: (state) => [Effect.runSyncWith(services)(relayFrom(state, target))],
      })
    }
  },
  Effect.catchIf(
    (error) => !(error instanceof SetupError),
    (error) => Effect.logWarning(`Spindle could not run after_subagent_created: ${error.message}`),
  ),
)

// R2: a child's initialization announces its own immediate children before it records its start. They are the only
// children it can have before then, and the only ones with a spawn group. The durable rows decide, because a reopened
// registry may no longer declare the relationship that spawned them. An agent with no hook to run reads nothing.
export const announceImmediate = Effect.fnUntraced(function* (hooks: HookScope, threadId: string) {
  if (countHooks(hooks, "after_subagent_created") === 0) {
    return
  }
  const rows = yield* (yield* SubagentStore).list(threadId)
  yield* announceChildren(
    hooks,
    rows.flatMap((row) => (row.spawn_group_id === null ? [] : [row.reference])),
  )
})

// R2: a root announces its direct immediate children after its own after_thread_created, then every new descendant is
// woken for its start obligation.
export const startImmediate = Effect.fnUntraced(function* (
  hooks: HookScope,
  control: ThreadControl,
  ownerId: string,
  spawned: readonly Spawned[],
) {
  const wake = Effect.forEach(spawned, ({ reference }) => control.of(reference).wake, { concurrency: 1, discard: true })
  // Each committed descendant owes its own start, even when the root's announcement is refused (fix rule F1).
  yield* announceChildren(
    hooks,
    spawned.flatMap((child) => (child.parentId === ownerId ? [child.reference] : [])),
  ).pipe(Effect.ensuring(wake))
})

/** @internal */
export type { ImmediateCycle }
