import type { EnvValueType, VariableDefinition } from "@standardagents/spec"
import { Config, type Context, Effect, Option, Predicate } from "effect"
import { SetupError } from "#runtime/execution/turn.ts"
import type { ThreadEnv, WriteOrigin } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { someIndex } from "#runtime/untrusted.ts"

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

const recordLearned = (set: Set<string>, name: string, value: string): void => {
  if (set instanceof LinkedSecrets) {
    set.recordLearned(name, value)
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
  set.add(value)
  recordLearned(set, name, value)
}

// Codex P1 & Copilot T3 on PR #70: whether a secret value was learned into this set from any env/instance source other
// than exempt.
export const hasLearnedOutside = (set: Set<string>, exempt: string, value: string, fromInstance = false): boolean => {
  if (set instanceof LinkedSecrets) return set.hasLearnedOutside(exempt, value, fromInstance)
  const names = learnedByName.get(set)?.get(value)
  if (names === undefined) return false
  for (const name of names) {
    if (name === exempt) continue
    if (fromInstance && name === `instance:${exempt}`) continue
    return true
  }
  return false
}

// Captures the values a caller supplied in a secret set before Spindle learns registry or thread rows into it.
export const callerSecretsOf = (set: Set<string>): ReadonlySet<string> => {
  if (set instanceof LinkedSecrets) return set.callerSecrets()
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
  readonly #sets: ReadonlyArray<Set<string>>

  constructor(...sets: ReadonlyArray<Set<string>>) {
    super()
    for (const set of sets) callerSecretsOf(set)
    this.#sets = sets
    for (const value of this.#union()) for (const set of sets) set.add(value)
  }

  callerSecrets(): ReadonlySet<string> {
    const union = new Set<string>()
    for (const set of this.#sets) for (const value of callerSecretsOf(set)) union.add(value)
    return union
  }

  recordLearned(name: string, value: string): void {
    for (const set of this.#sets) recordLearned(set, name, value)
  }

  hasLearnedOutside(exempt: string, value: string, fromInstance = false): boolean {
    return someIndex(this.#sets, (set) => hasLearnedOutside(set, exempt, value, fromInstance))
  }

  static {
    Object.defineProperty(LinkedSecrets.prototype, "size", {
      get(this: LinkedSecrets) {
        return this.#union().size
      },
    })
  }

  #union() {
    const union = new Set<string>()
    for (const set of this.#sets) for (const value of set) union.add(value)
    return union
  }

  override add(value: string) {
    for (const set of this.#sets) set.add(value)
    return this
  }

  override has(value: string) {
    return someIndex(this.#sets, (set) => set.has(value))
  }

  override delete(value: string) {
    let deleted = false
    for (const set of this.#sets) deleted = set.delete(value) || deleted
    return deleted
  }

  override clear() {
    for (const set of this.#sets) set.clear()
  }

  override values() {
    return this.#union().values()
  }

  override keys() {
    return this.values()
  }

  override entries() {
    return this.#union().entries()
  }

  override forEach(callback: (value: string, key: string, set: Set<string>) => void, thisArg?: unknown) {
    for (const value of this.#union()) callback.call(thisArg, value, value, this)
  }

  override [Symbol.iterator]() {
    return this.values()
  }
}

export const newSecrets = (values: Set<string> = new Set(), exempt?: SecretExemption): Secrets => {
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

const exempted = (secrets: Secrets, name: string, value: string, instance = false) =>
  secrets.exempt !== undefined &&
  name === secrets.exempt.name &&
  value === secrets.exempt.value &&
  (!instance || secrets.exempt.fromInstance === true)

// Secrets are learned before validation runs, so a malformed declaration list contributes nothing.
export const variablesOf = (variables: unknown): Array<VariableDefinition> =>
  Array.isArray(variables)
    ? variables.filter((variable) => Predicate.isObject(variable) && typeof variable.name === "string")
    : []

export const registerVariables = (secrets: Secrets, variables: ReadonlyArray<VariableDefinition>) => {
  for (const { type, name } of variables) (type === "secret" ? secrets.names : secrets.declaredText).add(name)
}

const threadType = (secrets: Secrets, row: ThreadEnv): EnvValueType =>
  secrets.names.has(row.name) ? "secret" : row.type

// Rule 47: a transferred row is a secret of this thread whatever its display type, which is what this returns.
export const learnRow = (secrets: Secrets, row: ThreadEnv, original = row.value) => {
  const type = threadType(secrets, row)
  if (row.transfer) secrets.transferred.add(row.name)
  if ((type === "secret" || row.transfer) && !exempted(secrets, row.name, row.value)) {
    secrets.values.add(row.value)
    recordLearned(secrets.values, row.name, row.value)
    // User code can still echo its original string after SQLite normalizes a lone surrogate.
    if (original !== row.value && !exempted(secrets, row.name, original)) {
      secrets.values.add(original)
      recordLearned(secrets.values, row.name, original)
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
  for (const row of yield* store.listEnv(threadId, origin)) learnRow(secrets, row)
  return {
    ...secrets,
    threadEnv: (name: string, handle: WriteOrigin | undefined = origin) => store.getEnv(threadId, name, handle),
  } satisfies Secrets
})

const own = (record: EnvRecord, name: string) =>
  record !== undefined && Object.hasOwn(record, name) && typeof record[name] === "string" ? record[name] : undefined

export const instanceEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(() => new SetupError({ message: `Instance environment read failed for ${name}` })),
  )

function secretDefault(secrets: Secrets, name: string, source: keyof EnvScope) {
  return (
    secrets.names.has(name) || !(secrets.declaredText.has(name) || (source === "agent" && secrets.agentText.has(name)))
  )
}

const sources = ["agent", "toolEntry", "prompt"] as const

function learnRecord(secrets: Secrets, source: keyof EnvScope, record: EnvRecord) {
  if (!Predicate.isObject(record)) return
  for (const [name, value] of Object.entries(record)) {
    if (typeof value === "string" && !exempted(secrets, name, value) && secretDefault(secrets, name, source))
      secrets.values.add(value)
  }
}

export function learnDefaults(secrets: Secrets, scope: EnvScope) {
  for (const source of sources) learnRecord(secrets, source, scope[source])
}

export const lookupEnv = Effect.fnUntraced(function* (
  scope: EnvScope,
  name: string,
  secrets: Secrets,
  origin?: WriteOrigin,
  instance?: typeof instanceEnv,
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
    }
  }
  for (const source of sources) {
    const value = own(scope[source], name)
    if (value === undefined) continue
    const secret = secretDefault(secrets, name, source)
    return { value, type: secret ? "secret" : "text", secret, transfer: false, fromInstance: false } as const
  }
  const value = yield* (instance ?? instanceEnv)(name)
  return value === undefined
    ? undefined
    : ({ value, type: "secret", secret: true, transfer: false, fromInstance: true } as const)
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
  if (row) learnRow(secrets, row)
  for (const source of sources) {
    const value = own(scope[source], name)
    if (value !== undefined && !exempted(secrets, name, value) && secretDefault(secrets, name, source))
      secrets.values.add(value)
  }
  const instance = yield* Effect.orElseSucceed(instanceEnv(name), () => undefined)
  if (instance !== undefined && !exempted(secrets, name, instance, true)) secrets.values.add(instance)
})
