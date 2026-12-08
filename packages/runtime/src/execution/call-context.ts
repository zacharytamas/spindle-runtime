import { Context, Effect, Fiber } from "effect"
import type { SqlClient } from "effect/sql/SqlClient"
import { chainExpired, pastSpan, SpanDeadline } from "#runtime/execution/abort-link.ts"
import type { Authority } from "#runtime/execution/authority.ts"
import { sleepUntil } from "#runtime/execution/deadline.ts"
import { declarationsOf } from "#runtime/execution/definition-facts.ts"
import type { Declarations, Facts } from "#runtime/execution/definition-facts.ts"
import { loadThreadSecrets, newSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { Registry } from "#runtime/registry/service.ts"
import { crossingThreads, identitiesAt } from "#runtime/store/database.ts"
import type { Identity } from "#runtime/store/database.ts"
import { HandleExpired, originFlow } from "#runtime/store/model.ts"
import type { Thread, WriteOrigin } from "#runtime/store/model.ts"
import { RunStore } from "#runtime/store/RunStore.ts"
import { classifiedAt } from "#runtime/store/SubagentStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

// Design note rules C39 to C44: the context of one call through a relayed handle. Its gate makes it, and its check,
// every commit, and its receipt read it. Nothing of it is stored on the handle, so no other call can change it.

// The declarations over a live set: their values join it, so redaction only widens (rule C28).
const secretsOver = ({ secrets }: Declarations, values: Set<string>): Secrets => {
  for (const value of secrets.values) {
    values.add(value)
  }
  return {
    ...newSecrets(values),
    names: new Set(secrets.names),
    agentText: new Set(secrets.agentText),
    declaredText: new Set(secrets.declaredText),
  }
}

// Design note rule 28: an identity's declarations are facts computed at startup, so reading them never waits.
const knownFacts = Registry.useSync(({ facts }) => facts)
const declarations = (identity: Identity) => Effect.map(knownFacts, (facts) => declarationsOf(facts, identity))

const classified = (target: Thread, declared: Declarations, values: Set<string>) =>
  Effect.map(loadThreadSecrets(target.id, secretsOver(declared, values)), (secrets) => ({ secrets, env: declared.env }))

// Rule C4: what a crossing learns of its target, every row it classifies and every value its agent declares, into the
// source's live set. It also returns the agent's env, the scope an env read through the handle resolves in. Inside a
// transaction it reads that transaction's rows.
export const classify = (target: Thread, values: Set<string>) =>
  Effect.flatMap(declarations(target), (declared) => classified(target, declared, values))

export interface Call {
  readonly authority: Authority
  // Rule 28: the facts its transactions classify with, read without the registry service.
  readonly facts: Facts
  // What the gate read: the target's agent and termination, and the identity of every thread of the crossing.
  readonly agentId: string
  readonly terminated: number | null
  readonly identities: ReadonlyMap<string, Identity>
  // Rule C41: each thread's declared names, which only widen: the names its links carry, the declarations of the
  // identities the gate and each later transaction read, and what the call dispatched.
  readonly names: Map<string, Set<string>>
}

const threadsOf = (authority: Authority) => crossingThreads(authority.target.id, authority.chain)

const made = (authority: Authority, facts: Facts, gate: Pick<Call, "agentId" | "terminated" | "identities">) => {
  const names = new Map<string, Set<string>>()
  for (const threadId of threadsOf(authority)) {
    names.set(threadId, new Set())
  }
  for (const link of authority.chain) {
    for (const name of link.names ?? []) {
      names.get(link.threadId)?.add(name)
    }
  }
  return { authority, facts, ...gate, names } satisfies Call
}

const learn = (call: Call, threadId: string, declared: Declarations) => {
  const names = call.names.get(threadId) ?? new Set()
  call.names.set(threadId, names)
  for (const name of declared.secrets.names) {
    names.add(name)
  }
  for (const value of declared.secrets.values) {
    call.authority.secrets.add(value)
  }
}

// Rule C41: each thread's declared names widen with the declarations of every identity the call reads for it.
const declare = (call: Call, identities: ReadonlyMap<string, Identity>) =>
  Effect.sync(() => {
    for (const [threadId, identity] of identities) {
      learn(call, threadId, declarationsOf(call.facts, identity))
    }
  })

// Rule C42: the deadline is absolute, so the span it bounds started at the invocation. M4-3b fix round 3: it ends when
// the monotonic clock reaches the deadline, never at an early platform alarm.
const expiry = (deadline: bigint) => Effect.andThen(sleepUntil(deadline), Effect.fail(new HandleExpired()))

// Rule C42: a wait of the runtime inside the span ends at the deadline, and the caller is told HandleExpired. Memory
// decides that, with no store read. Fix round 1, B9: work that would start after the deadline does not start, so a
// continuation that resumes after the expiry enters no code and writes nothing.
export const spanned = <A, E, R>(deadline: bigint | undefined, effect: Effect.Effect<A, E, R>) =>
  deadline === undefined
    ? effect
    : Effect.andThen(
        Effect.provideService(pastSpan, SpanDeadline, deadline),
        Effect.raceFirst(effect, expiry(deadline))
      )

// Rule C42: the producer of a direct run observes the deadline itself, so the caller stops waiting at it and leaves the
// run to settle on its own. The supervisor keeps the caller's flow waiting for the run (rule C24).
export const detachedUntil = <A, E, R>(deadline: bigint | undefined, effect: Effect.Effect<A, E, R>) =>
  deadline === undefined
    ? effect
    : Effect.flatMap(Effect.forkDetach(effect), (fiber) => Effect.raceFirst(Fiber.join(fiber), expiry(deadline)))

// Rule C39: the call a relayed handle's gate makes.
export const open = <E, R>(
  authority: Authority,
  gate: Effect.Effect<Pick<Call, "agentId" | "terminated" | "identities">, E, R>
) => Effect.zipWith(gate, knownFacts, (row, facts) => made(authority, facts, row))

// A call that no member's gate made, whose transactions read the identities themselves (rule C41).
const fresh = (authority: Authority) =>
  Effect.map(knownFacts, (facts) =>
    made(authority, facts, {
      agentId: authority.target.agentId,
      terminated: authority.terminated,
      identities: new Map(),
    })
  )

// The call a relayed write runs in. Each origin a handle gives reads it, and its absence is a defect (decision D6).
const Current = Context.Reference<Call | undefined>("spindle/Call", { defaultValue: () => undefined })

// Rule C41: a call learns the declarations of the identities its gate read before its work runs in its context.
export const within = <A, E, R>(call: Call, effect: Effect.Effect<A, E, R>) =>
  Effect.andThen(
    spanned(call.authority.deadline, declare(call, call.identities)),
    Effect.provideService(effect, Current, call)
  )

// Rule C40: work that checks crossed data outside a member's call, such as the error a member rejects with (R5).
export const freshly = <A, E, R>(authority: Authority, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(fresh(authority), (call) => within(call, effect))

// Decision D6: the bound control of rule C4 opens a call for an admission that no member's gate made, such as the
// message a lifecycle call sends to its child.
export const ownCall = <A, E, R>(authority: Authority, effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Current, (call) => (call?.authority === authority ? effect : freshly(authority, effect)))

// Rule C41 and T5: queueTool cannot wait, so its transactions read the identities themselves, from the facts.
export const synchronously = <A, E, R>(authority: Authority, effect: Effect.Effect<A, E, R>) =>
  Effect.provideServiceEffect(effect, Current, fresh(authority))

export const currentCall = Effect.filterOrElse(
  Current,
  (call): call is Call => call !== undefined,
  () => Effect.die(new Error("Spindle ran a relayed call outside its context"))
)

// Rule C36: the full set of the call at one transaction, the live set joined with what every thread of the crossing
// classifies then. Rule C41: each thread classifies with the call's names and the declarations of the identity the
// transaction reads for it.
export const fullSetAt = (call: Call, sql: SqlClient) =>
  Effect.gen(function* fullSetAt() {
    const threads = threadsOf(call.authority)
    yield* declare(call, yield* identitiesAt(sql, threads))
    const values = call.authority.secrets
    const none: ReadonlySet<string> = new Set()
    const sets = yield* Effect.forEach(
      threads,
      (threadId) => classifiedAt(sql, threadId, { values, names: call.names.get(threadId) ?? none }),
      { concurrency: 1 }
    )
    return new Set(sets.flatMap((set) => [...set]))
  })

// Rule C7: the origin the store fences a relayed write on. A relayed handle acts as an external caller (rule 28), so its
// flow is null. Rule C19: it carries the termination snapshot that cross read. Fix round 2, recheck finding 1: without
// a full set it checks liveness alone, so a guard that reads it classifies nothing.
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
        : Effect.die(new Error("Spindle checked a relayed write outside the call that made it"))
    ),
})

// Decision D6: the origin of one call, passed explicitly where the call's work leaves the caller's fiber.
export const callOrigin = (call: Call): WriteOrigin => ({
  ...fencedOrigin(call.authority),
  fullSet: (sql) => fullSetAt(call, sql),
})

// Rule C41: a handoff's commit classifies with the identity it makes its thread's.
export const declareFor = (call: Call, threadId: string, identity: Identity) =>
  spanned(call.authority.deadline, declare(call, new Map([[threadId, identity]])))

// Rule C41: a definition the call dispatched declares names for the thread whose rows they classify.
export const dispatch = (call: Call, threadId: string, names: Iterable<string>) => {
  const known = call.names.get(threadId) ?? new Set()
  call.names.set(threadId, known)
  for (const name of names) {
    known.add(name)
  }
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
  Effect.gen(function* classification() {
    const call = yield* Current
    const { target } = authority
    const identity = call?.identities.get(target.id) ?? target
    const declared = yield* declarations(identity)
    const secrets = yield* loadThreadSecrets(target.id, secretsOver(declared, authority.secrets))
    return { secrets, scope: { agent: declared.env, toolEntry: undefined, prompt: undefined } }
  })
