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
  // Recheck 1 F6: a name whose own values this set never learns, so it holds what every other source classifies.
  readonly exempt?: string
}

// Review finding 6: one live set over two. A direct run at rest redacts with its call's set (design note rule C6) and
// reports through its tree's printing set (rule C2), so a value it learns joins both at once, and it reads both as they
// are, before any output, its initialization's and its hold notices included. Review finding 4: each set starts with
// what the other held, so the printer and the caller also cover what the other learned before the run.
export class LinkedSecrets extends Set<string> {
  readonly #sets: ReadonlyArray<Set<string>>

  constructor(...sets: ReadonlyArray<Set<string>>) {
    super()
    this.#sets = sets
    for (const value of this.#union()) for (const set of sets) set.add(value)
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

export const newSecrets = (values: Set<string> = new Set(), exempt?: string): Secrets => ({
  names: new Set(),
  agentText: new Set(),
  declaredText: new Set(),
  values,
  transferred: new Set(),
  threadEnv: () => Effect.undefined,
  ...(exempt !== undefined && { exempt }),
})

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
  if ((type === "secret" || row.transfer) && row.name !== secrets.exempt) {
    secrets.values.add(row.value)
    // User code can still echo its original string after SQLite normalizes a lone surrogate.
    if (original !== row.value) secrets.values.add(original)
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
    if (typeof value === "string" && name !== secrets.exempt && secretDefault(secrets, name, source))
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
  const instance = yield* instanceEnv(name)
  return instance === undefined
    ? undefined
    : ({ value: instance, type: "secret", secret: true, transfer: false, fromInstance: true } as const)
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
  if (name === secrets.exempt) return
  const row = yield* secrets.threadEnv(name)
  if (row) learnRow(secrets, row)
  for (const source of sources) {
    const value = own(scope[source], name)
    if (value !== undefined && secretDefault(secrets, name, source)) secrets.values.add(value)
  }
  const instance = yield* Effect.orElseSucceed(instanceEnv(name), () => undefined)
  if (instance !== undefined) secrets.values.add(instance)
})
