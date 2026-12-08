import type { AgentDefinition, HookExecutionSource, PackageSignature } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import type { Context } from "effect"
import { flagEnabled, loadThreadSecrets } from "#runtime/execution/env.ts"
import type { EnvScope, Secrets } from "#runtime/execution/env.ts"
import { agentHooks, isHook, isThreadHook, turnHooks } from "#runtime/execution/hooks.ts"
import type { Composition, HookScope, HookSet, SelectedHook } from "#runtime/execution/hooks.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import type { ThreadControl } from "#runtime/execution/thread-state.ts"
import { scopeFor } from "#runtime/execution/tools.ts"
import { isAgentTool, isLoaded, lookup, relationshipsOf, SetupError } from "#runtime/execution/turn.ts"
import type { AgentSides, AutomatedSide, Loaded, PromptSideValue } from "#runtime/execution/turn.ts"
import { namespaceOf } from "#runtime/registry/definition.ts"
import type { Package } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import type { Thread } from "#runtime/store/model.ts"
import type { ThreadStore } from "#runtime/store/ThreadStore.ts"

// Design note section 12: what a child's parentHooks add to the hook positions of its direct parent.

type SideConfig = AgentDefinition["sideA"]

interface Side {
  readonly config: SideConfig | undefined
  readonly scope: EnvScope
}

type ByPosition = ReadonlyMap<string, readonly SelectedHook[]>

// One relationship or handoff. Rule 59: one that cannot resolve fails the first position it is enabled at.
interface Source {
  readonly flag: string | undefined
  readonly scope: EnvScope
  readonly failure: string | undefined
  readonly before: ByPosition
  readonly after: ByPosition
}

const NONE: ByPosition = new Map()

const signature = ({ signature: s }: Package): PackageSignature => ({
  packageId: s.packageId,
  version: s.version,
  source: s.source,
  packedAt: s.packedAt,
})

const broken = (flag: string | undefined, scope: EnvScope, failure: string): Source => ({
  flag,
  scope,
  failure,
  before: NONE,
  after: NONE,
})

// Rules 55, 56, and 59: each requirement resolves in the child's namespace as its own invocation, and a requirement
// without a stage runs after the parent's hooks. A child that requires nothing contributes no source.
const childSource = Effect.fnUntraced(function* childSource(
  label: string,
  name: string,
  child: Loaded<AgentDefinition> | undefined,
  reference: string,
  flag: string | undefined,
  scope: EnvScope
) {
  if (child === undefined) {
    return broken(flag, scope, `${label} ${name} names agent ${reference}, which did not load`)
  }
  const required: unknown = child.value.parentHooks
  if (!Array.isArray(required) || required.length === 0) {
    return undefined
  }
  const source: HookExecutionSource = {
    kind: "child",
    relationshipName: name,
    agentName: child.name,
    ...(child.package && { package: signature(child.package) }),
  }
  const before = new Map<string, SelectedHook[]>()
  const after = new Map<string, SelectedHook[]>()
  for (const requirement of required as readonly unknown[]) {
    if (!Predicate.isObject(requirement) || typeof requirement.hook !== "string") {
      continue
    }
    const found = yield* lookup("hook", requirement.hook, child)
    const value = found?.value
    if (found === undefined || !isHook(value) || !isThreadHook(value.hook)) {
      const problem = isHook(value) ? "is not a thread hook" : "is not a hook defined in its namespace"
      const failure = `${label} ${name} requires hook ${requirement.hook} of ${child.qualifiedName}, which ${problem}`
      return broken(flag, scope, failure)
    }
    const stage = requirement.stage === "before_parent" ? before : after
    stage.set(value.hook, [
      ...(stage.get(value.hook) ?? []),
      { id: value.id, definition: found, execute: value.execute, source },
    ])
  }
  return { flag, scope, failure: undefined, before, after } satisfies Source
})

// Rule 54: the relationships of side A, then of side B, in declaration order, hidden ones included.
const relationshipSources = Effect.fnUntraced(function* relationshipSources(
  agent: Loaded<AgentDefinition>,
  sides: readonly Side[]
) {
  const registry = yield* Registry
  const sources: Source[] = []
  for (const { config, scope } of sides) {
    for (const { name, declared } of relationshipsOf(config)) {
      const flag = typeof declared.optional === "string" ? declared.optional : undefined
      // Fix rule F3: an agent that no definition and no package names requires nothing, and the definition check refuses
      // it. One that failed to load, or that a package declares but did not load, is unloadable.
      const found = registry.resolve("agent", declared.agent, namespaceOf(agent))
      if (found._tag !== "Found" && !registry.declaredEntries.has(declared.agent)) {
        continue
      }
      const child = found._tag === "Found" && isLoaded(found.definition, "agent") ? found.definition : undefined
      const source = yield* childSource("Relationship", name, child, declared.agent, flag, scope)
      if (source) {
        sources.push(source)
      }
    }
  }
  return sources
})

// Rule 54: then the active prompt's handoffs, in prompt tool order.
const handoffSources = Effect.fnUntraced(function* handoffSources(turn: AutomatedSide) {
  const sources: Source[] = []
  if (turn.kind !== "prompt") {
    return sources
  }
  for (const { name, tool } of turn.tools.values()) {
    if (!isAgentTool(tool)) {
      continue
    }
    const source = yield* childSource("Handoff", name, tool, tool.qualifiedName, undefined, scopeFor(turn, undefined))
    if (source) {
      sources.push(source)
    }
  }
  return sources
})

// Decision D1: a flag is read when a position runs, as the lifecycle tools read it, and an enabled source that cannot
// resolve refuses the position before any of its hooks runs (decision D3). Fix rule F4: the refusal first reloads what
// the thread classifies, which another handle may have changed during the step. A creation has no stored thread yet.
const enabled = Effect.fnUntraced(function* enabled<R>(
  sources: readonly Source[],
  secrets: Secrets,
  reload: Effect.Effect<void, never, R>
) {
  const live: Source[] = []
  for (const source of sources) {
    if (source.flag !== undefined && !(yield* flagEnabled(source.scope, source.flag, secrets))) {
      continue
    }
    if (source.failure !== undefined) {
      yield* reload
      return yield* new SetupError({ message: redactor(secrets.values)(source.failure) })
    }
    live.push(source)
  }
  return live
})

const composition = (
  sources: readonly Source[],
  secrets: Secrets,
  reload: Effect.Effect<void, never, ThreadStore>,
  services: Context.Context<Registry | ThreadStore>
): Composition | undefined => {
  if (sources.length === 0) {
    return undefined
  }
  const counts = new Map<string, number>()
  let failing = 0
  for (const source of sources) {
    if (source.failure !== undefined) {
      failing++
    }
    for (const stage of [source.before, source.after]) {
      for (const [position, hooks] of stage) {
        counts.set(position, (counts.get(position) ?? 0) + hooks.length)
      }
    }
  }
  const count = (position: string) => failing + (counts.get(position) ?? 0)
  // A position reads only the flags of the sources that could change it.
  const reaches = (position: string) => (source: Source) =>
    source.failure !== undefined || source.before.has(position) || source.after.has(position)
  return {
    count,
    at: (position, base) =>
      count(position) === 0
        ? Effect.succeed(base)
        : Effect.map(
            Effect.provideContext(enabled(sources.filter(reaches(position)), secrets, reload), services),
            (live) => [
              ...live.flatMap((source) => source.before.get(position) ?? []),
              ...base,
              ...live.flatMap((source) => source.after.get(position) ?? []),
            ]
          ),
  }
}

// Fix rule F4: the classified rows of the thread a refusal reloads. A failed read leaves the values the run knows.
const reloadRows = (threadId: string, secrets: Secrets) => Effect.ignore(loadThreadSecrets(threadId, secrets))

const withSources = Effect.fnUntraced(function* withSources(
  set: HookSet,
  sources: readonly Source[],
  secrets: Secrets,
  threadId: string
) {
  const compose = composition(
    sources,
    secrets,
    reloadRows(threadId, secrets),
    yield* Effect.context<Registry | ThreadStore>()
  )
  return compose ? { ...set, compose } : set
})

const preparedSides = (sides: AgentSides): readonly Side[] =>
  [sides.a, sides.b].flatMap((side) =>
    side.kind === "human" ? [] : [{ config: side.config, scope: scopeFor(side, undefined) }]
  )

// A side that no run prepared yet reads its flags with the environment its definitions declare.
const definedSides = Effect.fnUntraced(function* definedSides(agent: Loaded<AgentDefinition>) {
  const sides: Side[] = []
  for (const config of [agent.value.sideA, agent.value.sideB]) {
    const prompt = typeof config?.prompt === "string" ? yield* lookup("prompt", config.prompt, agent) : undefined
    sides.push({ config, scope: { agent: agent.value.env, toolEntry: undefined, prompt: prompt?.value.env } })
  }
  return sides
})

// Decision D2: a prompt's writes compose its own base set, both sides' relationships, and its handoffs.
export const promptParentHooks = Effect.fnUntraced(function* promptParentHooks(
  thread: { readonly sides: AgentSides; readonly secrets: Secrets; readonly thread: { readonly id: string } },
  turn: PromptSideValue
) {
  const sources = [
    ...(yield* relationshipSources(turn.agent, preparedSides(thread.sides))),
    ...(yield* handoffSources(turn)),
  ]
  return yield* withSources(yield* turnHooks(turn), sources, thread.secrets, thread.thread.id)
})

// Decision D2: inbound delivery and a handler's writes compose the agent's base set with both sides' relationships.
export const agentParentHooks = Effect.fnUntraced(function* agentParentHooks(
  sides: AgentSides,
  secrets: Secrets,
  threadId: string
) {
  const sources = yield* relationshipSources(sides.agent, preparedSides(sides))
  return yield* withSources(yield* agentHooks(sides.agent), sources, secrets, threadId)
})

// Rule 58: a child's first run composes after_thread_created before any side is prepared.
export const initialParentHooks = Effect.fnUntraced(function* initialParentHooks(
  agent: Loaded<AgentDefinition>,
  secrets: Secrets,
  threadId: string
) {
  const sources = yield* relationshipSources(agent, yield* definedSides(agent))
  return yield* withSources(yield* agentHooks(agent), sources, secrets, threadId)
})

// Rule 58, decision D5 and fix rule F4: a root's birth hooks run at rest with its relationships' requirements. A scope
// that runs any prepares the agent's secrets as one with hooks of its own does, its prompts' declarations included.
export const rootParentHooks = Effect.fnUntraced(function* rootParentHooks(
  thread: Thread,
  control: ThreadControl,
  agent: Loaded<AgentDefinition> | undefined,
  secrets: Set<string> | undefined
) {
  const sources = agent === undefined ? [] : yield* relationshipSources(agent, yield* definedSides(agent))
  const rest = yield* atRest(thread, control, { learn: sources.length > 0, ...(secrets && { secrets }) })
  return {
    ...rest.hooks,
    set: yield* withSources(rest.hooks.set, sources, rest.secrets, thread.id),
  } satisfies HookScope
})

// Decision D4: each thread a creation writes resolves its enabled requirements in the creation's transaction.
export const requireParentHooks = Effect.fnUntraced(function* requireParentHooks(
  agent: Loaded<AgentDefinition>,
  config: SideConfig | undefined,
  scope: EnvScope,
  secrets: Secrets
) {
  yield* enabled(yield* relationshipSources(agent, [{ config, scope }]), secrets, Effect.void)
})

// Decision D8: a handoff target's relationships and its entry prompt's handoffs resolve before the owner changes.
export const preflightParentHooks = Effect.fnUntraced(function* preflightParentHooks(
  sides: AgentSides,
  active: AutomatedSide,
  secrets: Secrets,
  threadId: string
) {
  const sources = [
    ...(yield* relationshipSources(sides.agent, preparedSides(sides))),
    ...(yield* handoffSources(active)),
  ]
  yield* enabled(sources, secrets, reloadRows(threadId, secrets))
})
