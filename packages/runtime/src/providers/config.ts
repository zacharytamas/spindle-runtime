import type {
  LLMProviderInterface,
  ModelDefinition,
  ProviderConfigSlot,
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ThreadState,
} from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import { FetchHttpClient } from "effect/http"
import { instanceEnv } from "#runtime/execution/config-snapshot.ts"
import { learnValue } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { DeclaredModel, Loaded } from "#runtime/execution/turn.ts"
import type { Registry } from "#runtime/registry/service.ts"
import { describeCause } from "#runtime/untrusted.ts"

const isSource = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && ((value.type === "env" && typeof value.name === "string") || value.type === "const")

export const coerce = (value: unknown, type: unknown) => {
  if (typeof value !== "string") {
    return value
  }
  if (type === "number" && value.trim() !== "" && Number.isFinite(Number(value))) {
    return Number(value)
  }
  if (type === "boolean" && (value === "true" || value === "false")) {
    return value === "true"
  }
  return value
}

interface Resolution {
  readonly readEnv: typeof instanceEnv
  readonly missing: string[]
  readonly secrets: Secrets
}

const learn = (found: Resolution, name: string | undefined, value: unknown) => {
  if (name !== undefined) {
    found.secrets.names.add(name)
  }
  if (typeof value === "string") {
    learnValue(found.secrets, value)
  }
}

const fromSlot = Effect.fn("fromSlot")(function* (key: string, slot: ProviderConfigSlot, found: Resolution) {
  const value = (slot.defaultEnv === undefined ? undefined : yield* found.readEnv(slot.defaultEnv)) ?? slot.default
  if (value === undefined && slot.required === true) {
    found.missing.push(slot.defaultEnv ?? key)
  }
  if (slot.type === "secret") {
    learn(found, slot.defaultEnv, value)
  }
  return coerce(value, slot.type)
})

const resolveSource = Effect.fnUntraced(function* (
  source: Record<string, unknown>,
  slot: ProviderConfigSlot | undefined,
  found: Resolution,
) {
  if (source.type === "const") {
    if (slot?.type === "secret") {
      learn(found, undefined, source.value)
    }
    return source.value
  }
  const name = String(source.name)
  const value = (yield* found.readEnv(name)) ?? source.default
  const required = typeof source.required === "boolean" ? source.required : slot?.required === true
  if (value === undefined && required) {
    found.missing.push(name)
  }
  const type = source.valueType ?? slot?.type
  if (type === undefined || source.valueType === "secret" || slot?.type === "secret") {
    learn(found, name, value)
  }
  return coerce(value, type)
})

// Providers section 1.3, Config Slots: an extension's value source wins, then the base slot's defaultEnv, then
// its default. A nested map resolves leaf by leaf, and a leaf with no value is left out.
const fromSource = (
  source: unknown,
  slot: ProviderConfigSlot | undefined,
  found: Resolution,
): Effect.Effect<unknown, SetupError, Registry> =>
  Effect.gen(function* () {
    if (isSource(source)) {
      return yield* resolveSource(source, slot, found)
    }
    if (!Predicate.isObject(source)) {
      if (slot?.type === "secret") {
        learn(found, undefined, source)
      }
      return source
    }
    const map: Record<string, unknown> = {}
    for (const [key, leaf] of Object.entries(source)) {
      const value = yield* fromSource(leaf, undefined, found)
      if (value !== undefined) {
        map[key] = value
      }
    }
    return map
  })

const isProvider = (value: unknown): value is LLMProviderInterface =>
  Predicate.isObject(value) && typeof value.stream === "function" && typeof value.generate === "function"

export const resolveConfig = Effect.fn("resolveConfig")(function* (
  model: Loaded<DeclaredModel>,
  secrets: Secrets,
  readEnv = instanceEnv,
) {
  const factory = model.value.provider as ProviderFactoryWithOptions
  const slots = factory.configSlots ?? {}
  const sources: Record<string, unknown> = factory.providerDefinition?.config ?? {}
  const found: Resolution = { missing: [], secrets, readEnv }
  const config: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(slots), ...Object.keys(sources)])) {
    const slot = slots[key]
    let value: unknown
    if (sources[key] !== undefined) {
      value = yield* fromSource(sources[key], slot, found)
    } else if (slot !== undefined) {
      value = yield* fromSlot(key, slot, found)
    }
    if (value !== undefined) {
      config[key] = value
    }
  }
  return { config, missing: found.missing }
})

export const providerConfig = Effect.fnUntraced(function* (model: Loaded<ModelDefinition>, secrets: Secrets) {
  const { config, missing } = yield* resolveConfig(model, secrets)
  if (missing.length > 0) {
    return yield* new SetupError({
      message: `The provider of model ${model.qualifiedName} needs ${missing.join(", ")}, which ${missing.length === 1 ? "has" : "have"} no value`,
    })
  }
  return config
})

// Shared providers are built during setup. A createFetch extension gets a fresh transport for each request.
export const providerFor = Effect.fn("providerFor")(function* (
  model: Loaded<ModelDefinition>,
  state: ThreadState,
  secrets: Secrets,
) {
  const factory = model.value.provider as ProviderFactoryWithOptions
  const definition = factory.providerDefinition
  const name = model.qualifiedName
  const config = yield* providerConfig(model, secrets)
  const transport = yield* FetchHttpClient.Fetch
  const resolved: ProviderFactoryConfig = {
    ...config,
    apiKey: typeof config.apiKey === "string" ? config.apiKey : "",
  }
  const build = Effect.try({
    try: () => {
      const fetch =
        definition?.createFetch === undefined
          ? transport
          : definition.createFetch({ providerName: definition.name, config: resolved, state })
      const instance: unknown = factory({ ...resolved, fetch }, { state })
      if (!isProvider(instance)) {
        throw new Error("it did not return an object with generate and stream methods")
      }
      return instance
    },
    catch: (cause) =>
      new SetupError({
        message: `The provider factory of model ${name} failed: ${describeCause(cause)}`,
      }),
  })
  return definition?.createFetch === undefined
    ? { lifetime: "shared" as const, provider: yield* build }
    : { lifetime: "perRequest" as const, build }
})
