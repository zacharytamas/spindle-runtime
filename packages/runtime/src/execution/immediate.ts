import type { AgentDefinition } from "@standardagents/spec"
import { Data, Effect, Predicate } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import type { SqlError } from "effect/sql/SqlError"
import { type EnvScope, flagEnabled, learnRow, lookupEnv, newSecrets, type Secrets } from "#runtime/execution/env.ts"
import { countHooks, type HookScope, observeHooks } from "#runtime/execution/hooks.ts"
import { declaredSides, learnSideSecrets, promptSecrets } from "#runtime/execution/prepare-sides.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { learnRegistrySecrets } from "#runtime/execution/registry-secrets.ts"
import { descriptionOf } from "#runtime/execution/relationships.ts"
import { resolveTransfers, type SubagentEnvRequired, type Transfer } from "#runtime/execution/scoped-env.ts"
import { relayFrom, type ThreadControl } from "#runtime/execution/thread-state.ts"
import {
  type DeclaredTurn,
  type Loaded,
  lookup,
  type Relationship,
  relationshipsOf,
  SetupError,
} from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/Registry.ts"
import { nowMicros } from "#runtime/store/database.ts"
import type { ValueNotJson } from "#runtime/store/model.ts"
import { type ChildRows, insertChild, SubagentStore } from "#runtime/store/SubagentStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note section 13: a thread's immediate children are created with it, in its creation's transaction.

// Rule 64 and R2: the definition check refuses an immediate cycle. A caller that skips it is stopped by the ancestors.
class ImmediateCycle extends Data.TaggedError("ImmediateCycle")<{ readonly members: ReadonlyArray<string> }> {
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

// A new thread whose immediate children are spawned: its rows so far are only the values its parent transferred. known
// is what the code that created the tree classifies, which no field of the tree shows (review finding 6).
interface Parent {
  readonly id: string
  readonly agent: Loaded<AgentDefinition>
  readonly env: ReadonlyArray<Transfer>
  readonly ancestors: ReadonlyArray<string>
  readonly known: ReadonlySet<string>
  // Recheck 1 F6: what a root's creating code classifies apart from any variable name, its own secrets, and the rows a
  // manual creator classifies, by name.
  readonly caller?: ReadonlySet<string>
  readonly named?: ReadonlyArray<Transfer>
}

export interface Spawned {
  readonly reference: string
  readonly parentId: string
}

type SideConfig = AgentDefinition["sideA"]

// R2: the parent's transfers are seeded before its flags, hints and relationships are read, and its declarations
// classify what it holds as a run would.
const parentSecrets = Effect.fnUntraced(function* (parent: Parent, exempt?: string) {
  const rows = new Map(parent.env.map((row) => [row.name, { ...row, transfer: true }]))
  const secrets: Secrets = {
    ...newSecrets(new Set(parent.known), exempt),
    threadEnv: (name) => Effect.succeed(rows.get(name)),
  }
  for (const row of rows.values()) learnRow(secrets, row)
  const sides = yield* Effect.orElseSucceed(declaredSides(parent.agent), () => [])
  yield* Effect.ignore(learnSideSecrets(sides, secrets, parent.agent))
  return { secrets, sides }
})

// Review finding 8: a side reads with its own prompt's declarations, as that side's run would.
const sideScope = Effect.fnUntraced(function* (
  agent: Loaded<AgentDefinition>,
  config: SideConfig | undefined,
  sides: ReadonlyArray<DeclaredTurn>,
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
  if (!declared.immediate) return undefined
  if (typeof declared.optional === "string" && !(yield* flagEnabled(scope, declared.optional, secrets)))
    return undefined
  const agent = yield* lookup("agent", declared.agent, parent.agent)
  if (agent === undefined)
    return yield* new SetupError({
      message: `Immediate relationship ${name} of ${parent.agent.qualifiedName} names ${declared.agent}, which is not defined`,
    })
  if (parent.ancestors.includes(agent.qualifiedName))
    return yield* new ImmediateCycle({ members: [...parent.ancestors, agent.qualifiedName] })
  return agent
})

// Decision D4, review finding 6 and recheck 1 F6: a promoted value shows itself, but not a value that a source besides
// its own name classifies, learned again with that name exempt: a root caller's own secrets, a row or transfer of
// another name, a definition's secret under another name, and what a manual caller's set holds besides the registry's
// values and the rows of this name.
// shortcut: a manual caller's run-level secret equal to a registry value or row of this name shows, until a run keeps
// its caller's secrets apart from what it learns.
const independentOf = Effect.fnUntraced(function* (
  parent: Parent,
  variable: string,
  transfers: ReadonlyArray<Transfer>,
) {
  const rows = [...(parent.named ?? []), ...parent.env, ...transfers]
  const own = new Set(rows.flatMap((row) => (row.name === variable ? [row.value] : [])))
  const learned = newSecrets()
  if (parent.caller === undefined) yield* learnRegistrySecrets(learned)
  const caller = parent.caller ?? [...parent.known].filter((value) => !learned.values.has(value) && !own.has(value))
  const other = rows.flatMap((row) => (row.name === variable ? [] : [row.value]))
  const independent = newSecrets(new Set([...caller, ...other]), variable)
  yield* learnRegistrySecrets(independent)
  return (yield* parentSecrets({ ...parent, known: independent.values }, variable)).secrets.values
})

// Rule 62 and decision D4: nameEnv and descriptionEnv show their values, and every other field redacts the parent's
// known secrets and every transferred value.
const childRows = Effect.fnUntraced(function* (
  { name, declared }: Relationship,
  child: Loaded<AgentDefinition>,
  scope: EnvScope,
  secrets: Secrets,
  parent: Parent,
) {
  const transfers = yield* resolveTransfers(name, declared, scope, secrets)
  const form = Predicate.isObject(declared.immediate) ? declared.immediate : {}
  const all = new Set([...secrets.values, ...transfers.map((row) => row.value)])
  const promoted = Effect.fnUntraced(function* (variable: string | undefined) {
    if (variable === undefined) return undefined
    const found = yield* lookupEnv(scope, variable, secrets)
    return found && redactor(yield* independentOf(parent, variable, transfers))(found.value)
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

// Rules 61 to 63 and R2: side A then side B, in declaration order, hidden and handler-owned relationships included. Each
// child gets its thread, registry row and transfers with no queue entry, then its own immediate tree, depth first. One
// spawn group per parent.
export const spawnImmediate = (
  sql: SqlClient,
  parent: Parent,
): Effect.Effect<ReadonlyArray<Spawned>, ImmediateRefused, Registry> =>
  Effect.gen(function* () {
    const { secrets: shared, sides } = yield* parentSecrets(parent)
    const spawnGroupId = crypto.randomUUID()
    const spawned: Array<Spawned> = []
    for (const side of ["a", "b"] as const) {
      const config = side === "a" ? parent.agent.value.sideA : parent.agent.value.sideB
      const { scope, secrets } = yield* sideScope(parent.agent, config, sides, shared)
      for (const relationship of relationshipsOf(config)) {
        const agent = yield* immediateAgent(parent, relationship, scope, secrets)
        if (agent === undefined) continue
        const rows = yield* childRows(relationship, agent, scope, secrets, parent)
        const { reference } = yield* insertChild(sql, parent.id, { ...rows, side, spawnGroupId }, yield* nowMicros)
        const ancestors = [...parent.ancestors, agent.qualifiedName]
        const below = yield* spawnImmediate(sql, { ...parent, id: reference, agent, env: rows.transfers, ancestors })
        spawned.push({ reference, parentId: parent.id }, ...below)
      }
    }
    return spawned
  })

// Rule 19 and R2: an owner's after_subagent_created hooks see each new child through a handle that ends with the hook.
// They run after the commit, outside the write lock, and a failure leaves the children as they are.
export const announceChildren = Effect.fnUntraced(
  function* (hooks: HookScope, references: ReadonlyArray<string>) {
    if (countHooks(hooks, "after_subagent_created") === 0) return
    const services = yield* Effect.context<Registry | Stores>()
    for (const reference of references) {
      const target = yield* (yield* ThreadStore).getThread(reference)
      yield* observeHooks(hooks, "after_subagent_created", [], {
        argsFor: (state) => [Effect.runSyncWith(services)(relayFrom(state, target))],
      })
    }
  },
  Effect.catch((error) => Effect.logWarning(`Spindle could not run after_subagent_created: ${error.message}`)),
)

// R2: a child's initialization announces its own immediate children before it records its start. They are the only
// children it can have before then, and the only ones with a spawn group. The durable rows decide, because a reopened
// registry may no longer declare the relationship that spawned them. An agent with no hook to run reads nothing.
export const announceImmediate = Effect.fnUntraced(function* (hooks: HookScope, threadId: string) {
  if (countHooks(hooks, "after_subagent_created") === 0) return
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
  spawned: ReadonlyArray<Spawned>,
) {
  yield* announceChildren(
    hooks,
    spawned.flatMap((child) => (child.parentId === ownerId ? [child.reference] : [])),
  )
  for (const { reference } of spawned) yield* control.of(reference).wake
})
