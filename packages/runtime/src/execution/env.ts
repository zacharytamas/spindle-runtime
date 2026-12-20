import type { EnvValueType, VariableDefinition } from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import type { Context } from "effect"
import { instanceEnv } from "#runtime/execution/config-snapshot.ts"
import { sameMembers, transferMarker } from "#runtime/execution/redact.ts"
import { INSTANCE_ORIGIN } from "#runtime/store/model.ts"
import type { ThreadEnv, WriteOrigin } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { everyIndex, someIndex } from "#runtime/untrusted.ts"

export type EnvRecord = Readonly<Record<string, string>> | undefined

export interface EnvScope {
  readonly agent: EnvRecord
  readonly toolEntry: EnvRecord
  readonly prompt: EnvRecord
}

export interface SecretExemption {
  readonly name: string
  readonly value: string
  readonly fromInstance?: boolean
}

export interface Secrets {
  readonly names: Set<string>
  readonly agentText: Set<string>
  readonly declaredText: Set<string>
  readonly values: Set<string>
  // Rule 47 and decision D6: the names of rows a parent transferred, which prompt interpolation refuses at any length.
  readonly transferred: Set<string>
  readonly threadEnv: (
    name: string,
    origin?: WriteOrigin,
  ) => ReturnType<Context.Service.Shape<typeof ThreadStore>["getEnv"]>
  // Recheck 2 F6: one promoted (name, value) skipped during independent-secret learning on its transfer path.
  readonly exempt?: SecretExemption
}

const initialCallers = new WeakMap<Set<string>, ReadonlySet<string>>()
const learnedByName = new WeakMap<Set<string>, Map<string, Set<string>>>()
const linkedSets = new WeakMap<Set<string>, readonly Set<string>[]>()
const observers = new WeakMap<Set<string>, Set<(value: string) => void>>()

const notifyAdded = (set: Set<string>, value: string): void => {
  const listeners = observers.get(set)
  if (listeners !== undefined) {
    for (const listener of listeners) {
      listener(value)
    }
  }
  const members = linkedSets.get(set)
  if (members !== undefined) {
    for (const member of members) {
      notifyAdded(member, value)
    }
  }
}

const addValue = (set: Set<string>, value: string): void => {
  const had = set.has(value)
  set.add(value)
  if (!had) {
    notifyAdded(set, value)
  }
}

export const observeSecrets = (set: Set<string>, onAdd: (value: string) => void): (() => void) => {
  let listeners = observers.get(set)
  if (listeners === undefined) {
    listeners = new Set()
    observers.set(set, listeners)
  }
  listeners.add(onAdd)
  return () => {
    listeners.delete(onAdd)
    if (listeners.size === 0) {
      observers.delete(set)
    }
  }
}

const recordLearned = (set: Set<string>, name: string, value: string): void => {
  const members = linkedSets.get(set)
  if (members !== undefined) {
    for (const member of members) {
      recordLearned(member, name, value)
    }
    return
  }
  let byValue = learnedByName.get(set)
  if (byValue === undefined) {
    byValue = new Map()
    learnedByName.set(set, byValue)
  }
  let names = byValue.get(value)
  if (names === undefined) {
    names = new Set()
    byValue.set(value, names)
  }
  names.add(name)
}

export const recordSecret = (set: Set<string>, name: string, value: string): void => {
  addValue(set, value)
  recordLearned(set, name, value)
}

// M7 design note rule 19: the pair's marker joins the set, and its size, the version a screen reads, grows with it, so a
// second name for a value the set already holds refreshes every cached screen.
const recordTransfer = (set: Set<string>, name: string, value: string): void => {
  addValue(set, transferMarker(name, value))
}

// Codex P1 & Copilot T3 on PR #70: whether a secret value was learned into this set from any env/instance source other
// than exempt.
export const hasLearnedOutside = (set: Set<string>, exempt: string, value: string, fromInstance = false): boolean => {
  const members = linkedSets.get(set)
  if (members !== undefined) {
    return someIndex(members, (member) => hasLearnedOutside(member, exempt, value, fromInstance))
  }
  const names = learnedByName.get(set)?.get(value)
  if (names === undefined) {
    return false
  }
  for (const name of names) {
    if (name === exempt) {
      continue
    }
    if (fromInstance && name === `instance:${exempt}`) {
      continue
    }
    return true
  }
  return false
}

// Captures the values a caller supplied in a secret set before Spindle learns registry or thread rows into it.
export const callerSecretsOf = (set: Set<string>): ReadonlySet<string> => {
  const members = linkedSets.get(set)
  if (members !== undefined) {
    const union = new Set<string>()
    for (const member of members) {
      for (const value of callerSecretsOf(member)) {
        union.add(value)
      }
    }
    return union
  }
  let captured = initialCallers.get(set)
  if (captured === undefined) {
    captured = new Set(set)
    initialCallers.set(set, captured)
  }
  return captured
}

// Review finding 6: one live set over two. A direct run at rest redacts with its call's set (design note rule C6) and
// reports through its tree's printing set (rule C2), so a value it learns joins both at once, and it reads both as they
// are, before any output, its initialization's and its hold notices included. Review finding 4: each set starts with
// what the other held, so the printer and the caller also cover what the other learned before the run.
export class LinkedSecrets extends Set<string> {
  readonly #sets: readonly Set<string>[]
  #cache: { readonly union: Set<string>; readonly snaps: readonly (readonly string[])[] } | undefined

  constructor(...sets: readonly Set<string>[]) {
    super()
    for (const set of sets) {
      callerSecretsOf(set)
    }
    this.#sets = sets
    linkedSets.set(this, sets)
    for (const value of this.#synced()) {
      for (const set of sets) {
        set.add(value)
      }
    }
    this.#cache = undefined
  }

  static {
    Object.defineProperty(LinkedSecrets.prototype, "size", {
      get(this: LinkedSecrets) {
        return this.#synced().size
      },
    })
  }

  #synced(): Set<string> {
    const cache = this.#cache
    if (cache !== undefined && everyIndex(this.#sets, (set, index) => sameMembers(set, cache.snaps[index] ?? []))) {
      return cache.union
    }
    const union = new Set<string>()
    const snaps = this.#sets.map((set) => {
      const snap = [...set]
      for (const value of snap) {
        union.add(value)
      }
      return snap
    })
    this.#cache = { union, snaps }
    return union
  }

  override add(value: string) {
    for (const set of this.#sets) {
      set.add(value)
    }
    this.#cache = undefined
    return this
  }

  override has(value: string) {
    return someIndex(this.#sets, (set) => set.has(value))
  }

  override delete(value: string) {
    let deleted = false
    for (const set of this.#sets) {
      deleted = set.delete(value) || deleted
    }
    this.#cache = undefined
    return deleted
  }

  override clear() {
    for (const set of this.#sets) {
      set.clear()
    }
    this.#cache = undefined
  }

  override values() {
    return this.#synced().values()
  }

  override keys() {
    return this.values()
  }

  override entries() {
    return this.#synced().entries()
  }

  override forEach(callback: (value: string, key: string, set: Set<string>) => void, thisArg?: unknown) {
    for (const value of this.#synced()) {
      callback.call(thisArg, value, value, this)
    }
  }

  override [Symbol.iterator]() {
    return this.values()
  }
}

export const newSecrets = (values = new Set<string>(), exempt?: SecretExemption): Secrets => {
  callerSecretsOf(values)
  return {
    names: new Set(),
    agentText: new Set(),
    declaredText: new Set(),
    values,
    transferred: new Set(),
    threadEnv: () => Effect.undefined,
    ...(exempt !== undefined && { exempt }),
  }
}

// Design note rule 28: a value a definition contributes, with the name an exemption skips it by. A value with no name,
// such as a provider setting's, is never skipped.
export interface Learned {
  readonly value: string
  readonly name: string | undefined
  readonly instance: boolean
}

const skips = (exempt: SecretExemption | undefined, { name, value, instance }: Learned) =>
  exempt !== undefined && name === exempt.name && value === exempt.value && (!instance || exempt.fromInstance === true)

const exempted = (secrets: Secrets, name: string, value: string, instance = false) =>
  skips(secrets.exempt, { name, value, instance })

// Rule 28: the facts record what learning contributes into a set, so a later exemption filters it without learning again.
const sinks = new WeakMap<Set<string>, Learned[]>()

export const recording = (learned: Learned[]) => {
  const values = new Set<string>()
  sinks.set(values, learned)
  return values
}

export const learnValue = (secrets: Secrets, value: string, name?: string, instance = false) => {
  if (name !== undefined && exempted(secrets, name, value, instance)) {
    return
  }
  addValue(secrets.values, value)
  sinks.get(secrets.values)?.push({ value, name, instance })
}

export const learnFacts = (values: Set<string>, learned: Iterable<Learned>, exempt?: SecretExemption) => {
  for (const item of learned) {
    if (!skips(exempt, item)) {
      addValue(values, item.value)
    }
  }
}

// Secrets are learned before validation runs, so a malformed declaration list contributes nothing.
export const variablesOf = (variables: unknown): VariableDefinition[] =>
  Array.isArray(variables)
    ? variables.filter((variable) => Predicate.isObject(variable) && typeof variable.name === "string")
    : []

export const registerVariables = (secrets: Secrets, variables: readonly VariableDefinition[]) => {
  for (const { type, name } of variables) {
    ;(type === "secret" ? secrets.names : secrets.declaredText).add(name)
  }
}

const threadType = (secrets: Secrets, row: ThreadEnv): EnvValueType =>
  secrets.names.has(row.name) ? "secret" : row.type

// Rule 47: a transferred row is a secret of this thread whatever its display type, which is what this returns.
export const learnRow = (secrets: Secrets, row: ThreadEnv, original = row.value) => {
  const type = threadType(secrets, row)
  if (row.transfer) {
    secrets.transferred.add(row.name)
  }
  if ((type === "secret" || row.transfer) && !exempted(secrets, row.name, row.value)) {
    addValue(secrets.values, row.value)
    recordLearned(secrets.values, row.name, row.value)
    if (row.transfer) {
      recordTransfer(secrets.values, row.name, row.value)
    }
    // User code can still echo its original string after SQLite normalizes a lone surrogate.
    if (original !== row.value && !exempted(secrets, row.name, original)) {
      addValue(secrets.values, original)
      recordLearned(secrets.values, row.name, original)
      if (row.transfer) {
        recordTransfer(secrets.values, row.name, original)
      }
    }
  }
  return type
}

// Read current rows for each lookup so a retained handle also sees writes from another connection.
export const loadThreadSecrets = Effect.fnUntraced(function* (
  threadId: string,
  secrets: Secrets,
  origin?: WriteOrigin,
) {
  const store = yield* ThreadStore
  for (const row of yield* store.listEnv(threadId, origin)) {
    learnRow(secrets, row)
  }
  return {
    ...secrets,
    threadEnv: (name: string, handle: WriteOrigin | undefined = origin) => store.getEnv(threadId, name, handle),
  } satisfies Secrets
})

const own = (record: EnvRecord, name: string) =>
  record !== undefined && Object.hasOwn(record, name) && typeof record[name] === "string" ? record[name] : undefined

const secretDefault = (secrets: Secrets, name: string, source: keyof EnvScope) =>
  secrets.names.has(name) || !(secrets.declaredText.has(name) || (source === "agent" && secrets.agentText.has(name)))

const sources = ["agent", "toolEntry", "prompt"] as const

const learnRecord = (secrets: Secrets, source: keyof EnvScope, record: EnvRecord) => {
  if (!Predicate.isObject(record)) {
    return
  }
  for (const [name, value] of Object.entries(record)) {
    if (typeof value === "string" && secretDefault(secrets, name, source)) {
      learnValue(secrets, value, name)
    }
  }
}

export const learnDefaults = (secrets: Secrets, scope: EnvScope) => {
  for (const source of sources) {
    learnRecord(secrets, source, scope[source])
  }
}

export const lookupEnv = Effect.fnUntraced(function* (
  scope: EnvScope,
  name: string,
  secrets: Secrets,
  origin?: WriteOrigin,
) {
  const row = yield* secrets.threadEnv(name, origin)
  if (row) {
    const type = threadType(secrets, row)
    return {
      value: row.value,
      type,
      secret: type === "secret" || row.transfer,
      transfer: row.transfer,
      fromInstance: false,
      origin: row.origin,
    }
  }
  // M4-5 fix round 2, F1: a definition's value has no origin of its own. A transfer gives it the resolving thread's.
  for (const source of sources) {
    const value = own(scope[source], name)
    if (value === undefined) {
      continue
    }
    const secret = secretDefault(secrets, name, source)
    const type = secret ? "secret" : "text"
    return { value, type, secret, transfer: false, fromInstance: false, origin: undefined } as const
  }
  const instance = yield* instanceEnv(name)
  return instance === undefined
    ? undefined
    : ({
        value: instance,
        type: "secret",
        secret: true,
        transfer: false,
        fromInstance: true,
        origin: INSTANCE_ORIGIN,
      } as const)
})

// Design note rule 7: a flag is on when its value reads true, 1, or yes in any case. A lookup that fails or finds
// nothing leaves it off. It is read at each use, never cached (rule 9).
export const flagEnabled = (scope: EnvScope, name: string, secrets: Secrets) =>
  Effect.map(
    Effect.orElseSucceed(lookupEnv(scope, name, secrets), () => undefined),
    (found) => found !== undefined && ["true", "1", "yes"].includes(found.value.toLowerCase()),
  )

// A definition or a thread row can hide an instance credential. Keep each classified value.
export const learnVariable = Effect.fnUntraced(function* (scope: EnvScope, name: string, secrets: Secrets) {
  const row = yield* secrets.threadEnv(name)
  if (row) {
    learnRow(secrets, row)
  }
  for (const source of sources) {
    const value = own(scope[source], name)
    if (value !== undefined && secretDefault(secrets, name, source)) {
      learnValue(secrets, value, name)
    }
  }
  const instance = yield* Effect.orElseSucceed(instanceEnv(name), () => undefined)
  if (instance !== undefined) {
    learnValue(secrets, instance, name, true)
  }
})
