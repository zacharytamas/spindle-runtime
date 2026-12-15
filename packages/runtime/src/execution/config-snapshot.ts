import { Config, ConfigProvider, Effect, Metric, Option, Predicate, Result } from "effect"
import { isPlain } from "#runtime/execution/redact.ts"
import { isAgentTool, isDeclaredModel, relationshipsOf, SetupError, transferredNames } from "#runtime/execution/turn.ts"
import type { DeclaredModel, Loaded } from "#runtime/execution/turn.ts"
import { builtinName, routeKey } from "#runtime/providers/connection.ts"
import type { Route, Routes } from "#runtime/providers/routes.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import { Registry } from "#runtime/registry/service.ts"
import { inStoreTransaction } from "#runtime/store/database.ts"

// Design note section 7, rules 26 to 29: configuration is read once, at startup, where the registry is built.

// Rule 26: the runtime's own settings. The process reads them first, and every other reader finds them absent.
const RUNTIME_SETTINGS: ReadonlySet<string> = new Set(["SPINDLE_ENCRYPTION_KEY", "SPINDLE_ENCRYPTION_KEY_FILE"])

// Audit fix round 1, finding 5: the environment provider reads an empty variable as absent, but rule 33 refuses an empty
// key setting beside the other, so a command's provider keeps the empty value of each runtime setting.
// M4-5 fix round 1, F2: fromEnv copies the environment at its first lookup, so each lookup makes its own and reads the
// process as it is then. Rule 28's exception needs that: a decision slot reads a rotated value at the call.
const current = (options?: { readonly preserveEmptyStrings: boolean }) =>
  ConfigProvider.make((path) => ConfigProvider.fromEnv(options).load(path))
const keepsEmpty = current({ preserveEmptyStrings: true })
const environment = current()
export const commandEnvironment = ConfigProvider.make((path) =>
  (path.length === 1 && RUNTIME_SETTINGS.has(String(path[0])) ? keepsEmpty : environment).load(path),
)

// A provider's answer for one name: a value, absent, or the read error.
type Answer = Result.Result<string | undefined, SetupError>

export interface Configuration {
  readonly routes: Routes
  readonly routeFor: (model: Loaded<DeclaredModel>) => Route | undefined
  // Rule 26: the private record of the runtime settings, which M4-2 consumes.
  readonly settings: ReadonlyMap<string, Answer>
  // Rule 27: the answer to every name a definition can make the runtime read.
  readonly snapshot: Map<string, Answer>
  // Rule 27: while the facts are computed, a name read for the first time joins the snapshot.
  readonly recording: boolean
}

const read = (name: string): Effect.Effect<Answer> =>
  Config.option(Config.String(name)).pipe(
    Effect.map(Option.getOrUndefined),
    Effect.mapError(() => new SetupError({ message: `Instance environment read failed for ${name}` })),
    Effect.result,
  )

// Rule 26: the provider every reader but the process gets.
const live = (name: string) => (RUNTIME_SETTINGS.has(name) ? Effect.succeed(Result.succeed(undefined)) : read(name))

// Rule 28's exception: a decision factory arrives with its call, so its slots read the live provider (rule 41).
export const liveEnv = (name: string) => Effect.flatMap(live(name), Effect.fromResult)

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u

// A definition's getter is module code, and one that throws holds no name. The validator reports it.
const tolerant = <A>(probe: () => A, otherwise: A) => {
  try {
    return probe()
  } catch {
    return otherwise
  }
}

// Audit fix round 1, P2: the names an agent's relationships read, as its flags, display names and transfers, taken as
// the create path and the lifecycle tools take them, so any string the validator accepts, held by an object of any
// class, is a name.
const relationshipNames = (definition: Definition) =>
  isAgentTool(definition)
    ? [definition.value.sideA, definition.value.sideB].flatMap((side) =>
        relationshipsOf(side).flatMap(({ declared }) => {
          const form = Predicate.isObject(declared.immediate) ? declared.immediate : {}
          return [declared.optional, form.nameEnv, form.descriptionEnv, ...transferredNames(declared)]
        }),
      )
    : []

// Rule 27: every name-shaped string in the definitions' data, keys and values, through plain objects, arrays, and the own
// properties of functions, and every name a relationship reads. Any other object, such as a schema, is read when the
// facts are computed.
const namesIn = (definitions: readonly Definition[]) => {
  const names = new Set<string>()
  const seen = new Set<object>()
  const visit = (value: unknown): void => {
    if (typeof value === "string") {
      if (NAME.test(value)) {
        names.add(value)
      }
      return
    }
    const isFunction = Predicate.isFunction(value)
    const walked = isFunction || (Predicate.isObjectOrArray(value) && tolerant(() => isPlain(value), false))
    if (!walked || seen.has(value)) {
      return
    }
    seen.add(value)
    // Metadata set on a function with defineProperty is not enumerable, and it holds names all the same.
    const keys = isFunction ? () => Object.getOwnPropertyNames(value) : () => Object.keys(value)
    for (const key of tolerant(keys, [])) {
      visit(key)
      visit(tolerant(() => Reflect.get(value, key), undefined))
    }
  }
  for (const definition of definitions) {
    if (Object.hasOwn(definition, "value")) {
      visit(definition.value)
    }
    for (const name of tolerant(() => relationshipNames(definition), [])) {
      if (typeof name === "string") {
        names.add(name)
      }
    }
  }
  return names
}

// Bind each model before reading credentials. Request inspection can also supply a model outside the registry.
const selectRoutes = (definitions: readonly Definition[], routes: Routes): Configuration["routeFor"] => {
  if (routes.size === 0) {
    return () => undefined
  }
  const selected = new WeakMap<Loaded<DeclaredModel>, Route | undefined>()
  const routeFor = (definition: Loaded<DeclaredModel>) => {
    if (!selected.has(definition)) {
      const { provider, model } = definition.value
      const name = builtinName(provider)
      selected.set(definition, name && typeof model === "string" ? routes.get(routeKey(name, model)) : undefined)
    }
    return selected.get(definition)
  }
  for (const definition of definitions) {
    tolerant(() => (isDeclaredModel(definition) ? routeFor(definition) : undefined), undefined)
  }
  return routeFor
}

export const takeSnapshot = Effect.fnUntraced(function* (
  definitions: readonly Definition[],
  routes: Routes = new Map(),
) {
  const settings = new Map<string, Answer>()
  for (const name of RUNTIME_SETTINGS) {
    settings.set(name, yield* read(name))
  }
  const snapshot = new Map<string, Answer>()
  const routeFor = selectRoutes(definitions, routes)
  const names = namesIn(definitions)
  for (const route of routes.values()) {
    if (route.apiKeyEnv !== undefined) {
      names.add(route.apiKeyEnv)
    }
  }
  for (const name of names) {
    snapshot.set(name, yield* live(name))
  }
  return { settings, snapshot, routes, routeFor, recording: true } satisfies Configuration
})

const misses = Metric.counter("spindle.config.snapshot_misses")

// Rule 29: the lookup a transaction reads configuration with. It completes synchronously. A name outside the snapshot is
// a defect, recorded first, so a caller that catches the defect still fails the suite. The record goes to the caller's
// registry, in the unlabelled series the suite reads, whatever metric attributes the caller holds.
export const snapshotEnv = (name: string): Effect.Effect<string | undefined, SetupError, Registry> =>
  Registry.use(({ configuration }) => {
    const answer = configuration.snapshot.get(name)
    if (answer !== undefined) {
      return Effect.fromResult(answer)
    }
    const defect = new Error(
      `Spindle read ${name} inside a transaction, and the configuration snapshot does not hold it`,
    )
    const record = Effect.provideService(Metric.update(misses, 1), Metric.CurrentMetricAttributes, {})
    return Effect.andThen(record, Effect.die(defect))
  })

// Rule 29: every read of instance configuration. A snapshot name reads from the snapshot and any other name reads the
// live provider, except inside a transaction, which reads the snapshot alone.
export const instanceEnv = (name: string): Effect.Effect<string | undefined, SetupError, Registry> =>
  Effect.flatMap(inStoreTransaction, (inside) =>
    inside
      ? snapshotEnv(name)
      : Registry.use(({ configuration }) => {
          const answer = configuration.snapshot.get(name)
          if (answer !== undefined) {
            return Effect.fromResult(answer)
          }
          return Effect.flatMap(live(name), (found) => {
            if (configuration.recording) {
              configuration.snapshot.set(name, found)
            }
            return Effect.fromResult(found)
          })
        }),
  )
