import { Cause, ConfigProvider, Context, Effect, Exit, Fiber } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { chainExpired, pastSpan, SpanDeadline, untilDeadline } from "#runtime/execution/abort-link.ts"
import type { Authority } from "#runtime/execution/authority.ts"
import { type EnvRecord, loadThreadSecrets, newSecrets, type Secrets } from "#runtime/execution/env.ts"
import { declaredSides, handoffEntryEnv, learnSideSecrets } from "#runtime/execution/prepare-sides.ts"
import { isDeclaredAgent, lookupAssignedRaw } from "#runtime/execution/turn.ts"
import { Registry } from "#runtime/registry/Registry.ts"
import { crossingThreads, type Identity, identitiesAt } from "#runtime/store/database.ts"
import { DeclarationsPending, HandleExpired, originFlow, type Thread, type WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"
import type { Stores } from "#runtime/store/sqlite.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Design note rules C39 to C44: the context of one call through a relayed handle. Its gate makes it, and its check,
// every commit, and its receipt read it. Nothing of it is stored on the handle, so no other call can change it.

// What an identity declares: the names its sides declare secret or text, the values its definitions and the
// configuration hold as secret, and the agent's env, which an env read through a handle resolves in (rule C18).
interface Declarations {
  readonly secrets: Pick<Secrets, "names" | "agentText" | "declaredText" | "values">
  readonly env: EnvRecord
}

// Design note rule C4: the target's declarations read as loaded, preparing no side, so no schema is converted and a tool
// or a model that no longer resolves drops no declaration (review findings 3 and 5). It reads no thread row, which each
// check classifies with these names when it runs.
const derive = Effect.fnUntraced(function* (threadId: string, identity: Identity) {
  const secrets = newSecrets()
  const agent = yield* lookupAssignedRaw("agent", identity.agentId)
  if (agent === undefined || !isDeclaredAgent(agent)) return { secrets, env: undefined } satisfies Declarations
  const entryEnv = yield* Effect.orElseSucceed(
    handoffEntryEnv({ id: threadId, ...identity }, identity.agentId),
    () => undefined,
  )
  yield* Effect.ignore(learnSideSecrets(yield* declaredSides(agent, entryEnv), secrets, agent, entryEnv))
  return { secrets, env: agent.value.env } satisfies Declarations
})

// The declarations over a live set: their values join it, so redaction only widens (rule C28).
const secretsOver = ({ secrets }: Declarations, values: Set<string>): Secrets => {
  for (const value of secrets.values) values.add(value)
  return {
    ...newSecrets(values),
    names: new Set(secrets.names),
    agentText: new Set(secrets.agentText),
    declaredText: new Set(secrets.declaredText),
  }
}

// Rule C41: a memo keyed by the registry, the identity, and the configuration it read, so an entry stands only for what
// it was derived from.
const memos = new WeakMap<object, WeakMap<object, Map<string, Declarations>>>()
const memoOf = Effect.gen(function* () {
  const registry = yield* Registry
  const config = yield* ConfigProvider.ConfigProvider
  const byConfig = memos.get(registry) ?? new WeakMap<object, Map<string, Declarations>>()
  memos.set(registry, byConfig)
  const memo = byConfig.get(config) ?? new Map<string, Declarations>()
  byConfig.set(config, memo)
  return memo
})
const keyOf = ({ agentId, handoffEntry }: Identity) => JSON.stringify([agentId, handoffEntry])

const classified = (target: Thread, declared: Declarations, values: Set<string>) =>
  Effect.map(loadThreadSecrets(target.id, secretsOver(declared, values)), (secrets) => ({ secrets, env: declared.env }))

// Rule C4: what a crossing learns of its target, every row it classifies and every value its agent declares, into the
// source's live set. It also returns the agent's env, the scope an env read through the handle resolves in.
export const classify = Effect.fnUntraced(function* (target: Thread, values: Set<string>) {
  const memo = yield* memoOf
  const declared = memo.get(keyOf(target)) ?? (yield* derive(target.id, target))
  memo.set(keyOf(target), declared)
  return yield* classified(target, declared, values)
})

// Rule C41 and fix round 1, B6: classify inside a transaction, which cannot wait. It derives with the services of the
// code outside the transaction, and is undefined when that would wait, so the caller ends the transaction and classifies
// outside it before it runs again.
export const classifyNow = Effect.fnUntraced(function* (
  services: Context.Context<Registry>,
  target: Thread,
  values: Set<string>,
) {
  const memo = yield* memoOf
  const declared = memo.get(keyOf(target)) ?? derivedNow(services, target.id, target)
  if (declared === undefined) return undefined
  memo.set(keyOf(target), declared)
  return yield* classified(target, declared, values)
})

export interface Call {
  readonly authority: Authority
  readonly memo: Map<string, Declarations>
  // The services a transaction derives a missing identity with, when it can without waiting.
  readonly services: Context.Context<Registry>
  // What the gate read: the target's agent and termination, and the identity of every thread of the crossing.
  readonly agentId: string
  readonly terminated: number | null
  readonly identities: ReadonlyMap<string, Identity>
  // Rule C41: each thread's declared names, which only widen: the names its links carry, the declarations of the
  // identities the gate and each later transaction read, and what the call dispatched.
  readonly names: Map<string, Set<string>>
}

const threadsOf = (authority: Authority) => crossingThreads(authority.target.id, authority.chain)

const made = (
  authority: Authority,
  memo: Call["memo"],
  services: Call["services"],
  gate: Pick<Call, "agentId" | "terminated" | "identities">,
) => {
  const names = new Map<string, Set<string>>()
  for (const threadId of threadsOf(authority)) names.set(threadId, new Set())
  for (const link of authority.chain) for (const name of link.names ?? []) names.get(link.threadId)?.add(name)
  return { authority, memo, services, ...gate, names } satisfies Call
}

const learn = (call: Call, threadId: string, declared: Declarations) => {
  const names = call.names.get(threadId) ?? new Set()
  call.names.set(threadId, names)
  for (const name of declared.secrets.names) names.add(name)
  for (const value of declared.secrets.values) call.authority.secrets.add(value)
}

// Rule C41: deriving can wait, so it runs outside any transaction, and each derivation is memoized for the next.
const declare = (call: Call, identities: ReadonlyMap<string, Identity>) =>
  Effect.forEach(
    identities,
    ([threadId, identity]) =>
      Effect.map(
        Effect.suspend(() => {
          const known = call.memo.get(keyOf(identity))
          return known ? Effect.succeed(known) : derive(threadId, identity)
        }),
        (declared) => {
          call.memo.set(keyOf(identity), declared)
          learn(call, threadId, declared)
        },
      ),
    { concurrency: 1, discard: true },
  )

const expiry = (deadline: bigint) => Effect.andThen(untilDeadline(deadline), Effect.fail(new HandleExpired()))

// Rule C42: a wait of the runtime inside the span ends at the deadline, and the caller is told HandleExpired. Memory
// decides that, with no store read. Fix round 1, B9: work that would start after the deadline does not start, so a
// continuation that resumes after the expiry enters no code and writes nothing.
export const spanned = <A, E, R>(deadline: bigint | undefined, effect: Effect.Effect<A, E, R>) =>
  deadline === undefined
    ? effect
    : Effect.andThen(
        Effect.provideService(pastSpan, SpanDeadline, deadline),
        Effect.raceFirst(effect, expiry(deadline)),
      )

// Rule C42: the producer of a direct run observes the deadline itself, so the caller stops waiting at it and leaves the
// run to settle on its own. The supervisor keeps the caller's flow waiting for the run (rule C24).
export const detachedUntil = <A, E, R>(deadline: bigint | undefined, effect: Effect.Effect<A, E, R>) =>
  deadline === undefined
    ? effect
    : Effect.flatMap(Effect.forkDetach(effect), (fiber) => Effect.raceFirst(Fiber.join(fiber), expiry(deadline)))

const madeWith = (authority: Authority, gate: Pick<Call, "agentId" | "terminated" | "identities">) =>
  Effect.zipWith(memoOf, Effect.context<Registry>(), (memo, services) => made(authority, memo, services, gate))

// Rule C39: the call a relayed handle's gate makes.
export const open = <E, R>(
  authority: Authority,
  gate: Effect.Effect<Pick<Call, "agentId" | "terminated" | "identities">, E, R>,
) => Effect.flatMap(gate, (row) => madeWith(authority, row))

// A call that no member's gate made, whose transactions read the identities themselves (rule C41).
const fresh = (authority: Authority) =>
  madeWith(authority, { agentId: authority.target.agentId, terminated: authority.terminated, identities: new Map() })

// The call a relayed write runs in. Each origin a handle gives reads it, and its absence is a defect (decision D6).
const Current = Context.Reference<Call | undefined>("spindle/Call", { defaultValue: () => undefined })

// Rule C41: a transaction that misses the memo ends with no effect, the call derives what it read outside any
// transaction, and the transaction runs again. A few retries, then the refusal, bound a run of handoffs with no deadline.
export const RETRIES = 3

// Fix round 1, B1: a refusal whose transaction already used its retries is final, so no enclosing retry runs the work
// before that transaction again, such as a direct run's producer or a hook whose writes committed.
const exhausted = new WeakSet<DeclarationsPending>()

const isPending = (error: unknown): error is DeclarationsPending =>
  error instanceof DeclarationsPending && !exhausted.has(error)

const refresh = (call: Call) =>
  Effect.flatMap(
    RunStore.use((runs) => runs.readGate(call.authority.target.id, originOf(call.authority))),
    (gate) => declare(call, gate.identities),
  )

type Refreshed = Effect.Error<ReturnType<typeof refresh>>

const retrying = <A, E, R>(call: Call, effect: Effect.Effect<A, E, R>) => {
  const attempt = (left: number): Effect.Effect<A, E | Refreshed | HandleExpired, R | Registry | Stores> =>
    Effect.catchIf(effect, isPending, (pending) => {
      if (left > 0) return Effect.andThen(spanned(call.authority.deadline, refresh(call)), attempt(left - 1))
      if (pending instanceof DeclarationsPending) exhausted.add(pending)
      return Effect.fail(pending)
    })
  return attempt(RETRIES)
}

export const within = <A, E, R>(call: Call, effect: Effect.Effect<A, E, R>) =>
  Effect.andThen(
    spanned(call.authority.deadline, declare(call, call.identities)),
    retrying(call, Effect.provideService(effect, Current, call)),
  )

// Rule C41 and fix round 1, B1: a transaction that runs after target code retries alone, so a miss never runs that code
// again. Outside a call it runs once.
export const transaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Current, (call) => (call === undefined ? effect : retrying(call, effect)))

// Rule C40: work that checks crossed data outside a member's call, such as the error a member rejects with (R5).
export const freshly = <A, E, R>(authority: Authority, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(fresh(authority), (call) => within(call, effect))

// Decision D6: the bound control of rule C4 opens a call for an admission that no member's gate made, such as the
// message a lifecycle call sends to its child.
export const ownCall = <A, E, R>(authority: Authority, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Current, (call) => (call?.authority === authority ? effect : freshly(authority, effect)))

// Rule C41 and T5: queueTool cannot wait, so its transactions derive what they miss without waiting, or refuse.
export const synchronously = <A, E, R>(authority: Authority, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(fresh(authority), (call) => Effect.provideService(effect, Current, call))

export const currentCall = Effect.flatMap(Current, (call) =>
  call === undefined ? Effect.die(new Error("Spindle ran a relayed call outside its context")) : Effect.succeed(call),
)

// Rule C41: a transaction cannot wait while it holds the connection. A derivation that completes without waiting runs in
// place, and one that would wait leaves the identity missing.
const derivedNow = (services: Context.Context<Registry>, threadId: string, identity: Identity) => {
  const exit = Effect.runSyncExitWith(services)(derive(threadId, identity))
  if (Exit.isSuccess(exit)) return exit.value
  const failure = Cause.squash(exit.cause)
  if (Cause.isAsyncFiberError(failure)) failure.fiber.interruptUnsafe()
  return undefined
}

// Rule C36: the full set of the call at one transaction, the live set joined with what every thread of the crossing
// classifies then. Rule C41: each thread classifies with the call's names and the declarations of the identity the
// transaction reads for it.
export const fullSetAt = (call: Call, sql: SqlClient) =>
  Effect.gen(function* () {
    const threads = threadsOf(call.authority)
    for (const [threadId, identity] of yield* identitiesAt(sql, threads)) {
      const declared = call.memo.get(keyOf(identity)) ?? derivedNow(call.services, threadId, identity)
      if (declared === undefined) return yield* new DeclarationsPending()
      call.memo.set(keyOf(identity), declared)
      learn(call, threadId, declared)
    }
    const values = call.authority.secrets
    const none: ReadonlySet<string> = new Set()
    const sets = yield* Effect.forEach(
      threads,
      (threadId) => classifiedAt(sql, threadId, { values, names: call.names.get(threadId) ?? none }),
      { concurrency: 1 },
    )
    return new Set(sets.flatMap((set) => [...set]))
  })

// Rule C7: the origin the store fences a relayed write on. A relayed handle acts as an external caller (rule 28), so its
// flow is null. Rule C19: it carries the termination snapshot that cross read. Fix round 2, recheck finding 1: without
// a full set it checks liveness alone, so a guard that reads it derives nothing and cannot miss the memo.
export const fencedOrigin = (authority: Authority) =>
  ({
    kind: "handle",
    flowId: null,
    terminated: authority.terminated,
    expired: () => chainExpired(authority.chain),
    chain: authority.chain,
  }) satisfies WriteOrigin

// Rule C39: the origin of a relayed write, whose full set is its call's.
export const originOf = (authority: Authority): WriteOrigin => ({
  ...fencedOrigin(authority),
  fullSet: (sql) =>
    Effect.flatMap(Current, (call) =>
      call?.authority === authority
        ? fullSetAt(call, sql)
        : Effect.die(new Error("Spindle checked a relayed write outside the call that made it")),
    ),
})

// Decision D6: the origin of one call, passed explicitly where the call's work leaves the caller's fiber.
export const callOrigin = (call: Call): WriteOrigin => ({
  ...fencedOrigin(call.authority),
  fullSet: (sql) => fullSetAt(call, sql),
})

// Rule C41: a handoff's commit classifies with the identity it makes its thread's, derived before its transaction.
export const declareFor = (call: Call, threadId: string, identity: Identity) =>
  spanned(call.authority.deadline, declare(call, new Map([[threadId, identity]])))

// Rule C41: a definition the call dispatched declares names for the thread whose rows they classify.
export const dispatch = (call: Call, threadId: string, names: Iterable<string>) => {
  const known = call.names.get(threadId) ?? new Set()
  call.names.set(threadId, known)
  for (const name of names) known.add(name)
}

// Rule C44: target code under a chain the store checks returns data only from a moment at which its call was live. A
// call never becomes live again, so a read of liveness after the data is enough. A state with no such link reads none.
const checked = (origin: WriteOrigin) =>
  origin.kind === "handle" &&
  someIndex(origin.chain ?? [], (link) => originFlow(link.origin) !== null || link.guards !== undefined)

export const afterRead = <A, E, R>(threadId: string, origin: WriteOrigin, effect: Effect.Effect<A, E, R>) =>
  checked(origin) ? Effect.tap(effect, () => RunStore.use((runs) => runs.live(threadId, origin))) : effect

// Rule C18: an env read through the handle classifies with the declarations of the agent its call's gate identified.
export const classification = (authority: Authority) =>
  Effect.gen(function* () {
    const call = yield* Current
    const target = authority.target
    const identity = call?.identities.get(target.id) ?? target
    const declared = call?.memo.get(keyOf(identity)) ?? (yield* derive(target.id, identity))
    const secrets = yield* loadThreadSecrets(target.id, secretsOver(declared, authority.secrets))
    return { secrets, scope: { agent: declared.env, toolEntry: undefined, prompt: undefined } }
  })
