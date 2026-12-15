import type {
  FetchLike,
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
import { redactor } from "#runtime/execution/redact.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { DeclaredModel, Loaded } from "#runtime/execution/turn.ts"
import { openRouterMessages } from "#runtime/providers/anthropic.ts"
import { routeFor } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { Registry } from "#runtime/registry/service.ts"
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

const learn = (secrets: Secrets, name: string | undefined, value: unknown) => {
  if (name !== undefined) {
    secrets.names.add(name)
  }
  if (typeof value === "string") {
    learnValue(secrets, value)
  }
}

const fromSlot = Effect.fn("fromSlot")(function* (key: string, slot: ProviderConfigSlot, found: Resolution) {
  const value = (slot.defaultEnv === undefined ? undefined : yield* found.readEnv(slot.defaultEnv)) ?? slot.default
  if (value === undefined && slot.required === true) {
    found.missing.push(slot.defaultEnv ?? key)
  }
  if (slot.type === "secret") {
    learn(found.secrets, slot.defaultEnv, value)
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
      learn(found.secrets, undefined, source.value)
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
    learn(found.secrets, name, value)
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
        learn(found.secrets, undefined, source)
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

const routedKey = Effect.fnUntraced(function* (
  route: Route,
  originalSlot: ProviderConfigSlot | undefined,
  found: Resolution,
) {
  let slot = originalSlot
  if (route.apiKeyEnv) {
    slot = { type: "secret", required: true, defaultEnv: route.apiKeyEnv }
  } else if (route.baseUrl || !slot) {
    return undefined
  }
  const value = yield* fromSlot("apiKey", slot, found)
  if (value === "" && slot.required) {
    found.missing.push(slot.defaultEnv ?? "apiKey")
    return undefined
  }
  return value
})

// Resolves a provider factory's config slots and its extension's value sources, recording missing required values.
export const resolveFactoryConfig = Effect.fn("resolveFactoryConfig")(function* (
  factory: ProviderFactoryWithOptions,
  secrets: Secrets,
  readEnv = instanceEnv,
  route?: Route,
) {
  const slots = factory.configSlots ?? {}
  const sources: Record<string, unknown> = factory.providerDefinition?.config ?? {}
  const found: Resolution = { missing: [], secrets, readEnv }
  const config: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(slots), ...Object.keys(sources)])) {
    const slot = slots[key]
    let value: unknown
    if (route && key === "baseUrl") {
      value = route.baseUrl ?? slot?.default
    } else if (route && key === "apiKey") {
      value = yield* routedKey(route, slot, found)
    } else if (sources[key] !== undefined) {
      value = yield* fromSource(sources[key], slot, found)
    } else if (slot !== undefined) {
      value = yield* fromSlot(key, slot, found)
    }
    if (value !== undefined) {
      config[key] = value
    }
  }
  return { config, missing: found.missing, route }
})

export const resolveConfig = Effect.fnUntraced(function* (
  model: Loaded<DeclaredModel>,
  secrets: Secrets,
  readEnv: typeof instanceEnv = instanceEnv,
) {
  const { configuration } = yield* Registry
  const factory = model.value.provider as ProviderFactoryWithOptions
  const route = routeFor(configuration.routes, factory, model.value.model)
  // The original key remains a secret even when the operator has routed the call elsewhere.
  const original = factory.configSlots?.apiKey?.defaultEnv
  if (route && original !== undefined) {
    learn(secrets, original, yield* Effect.orElseSucceed(readEnv(original), () => undefined))
  }
  return yield* resolveFactoryConfig(factory, secrets, readEnv, route)
})

export const completeConfig = (
  label: string,
  { config, missing }: { readonly config: Record<string, unknown>; readonly missing: readonly string[] },
) =>
  missing.length > 0
    ? Effect.fail(
        new SetupError({
          message: `The provider of ${label} needs ${missing.join(", ")}, which ${missing.length === 1 ? "has" : "have"} no value`,
        }),
      )
    : Effect.succeed(config)

export const providerConfig = Effect.fnUntraced(function* (model: Loaded<ModelDefinition>, secrets: Secrets) {
  return yield* completeConfig(`model ${model.qualifiedName}`, yield* resolveConfig(model, secrets))
})

// Builds one provider instance. A request-scoped build hands the factory the executing thread's state, and a catalog
// build hands it no context at all. A createFetch extension gets a transport made for this instance.
export const instantiate = (
  factory: ProviderFactoryWithOptions,
  config: Record<string, unknown>,
  transport: FetchLike,
  state: ThreadState | undefined,
  label: string,
  secrets: Secrets,
) =>
  Effect.try({
    try: () => {
      const definition = factory.providerDefinition
      const resolved: ProviderFactoryConfig = {
        ...config,
        apiKey: typeof config.apiKey === "string" ? config.apiKey : "",
      }
      const fetch =
        definition?.createFetch === undefined
          ? transport
          : definition.createFetch({
              providerName: definition.name,
              config: resolved,
              ...(state === undefined ? {} : { state }),
            })
      const instance: unknown = factory({ ...resolved, fetch }, state === undefined ? undefined : { state })
      if (!isProvider(instance)) {
        throw new Error("it did not return an object with generate and stream methods")
      }
      return instance
    },
    catch: (cause) =>
      new SetupError({
        message: redactor(secrets.values)(`The provider factory of ${label} failed: ${describeCause(cause)}`),
      }),
  })

// Shared providers are built during setup. A createFetch extension gets a fresh transport for each request.
export const providerFor = Effect.fn("providerFor")(function* (
  model: Loaded<ModelDefinition>,
  state: ThreadState,
  secrets: Secrets,
) {
  const factory = model.value.provider as ProviderFactoryWithOptions
  const resolved = yield* resolveConfig(model, secrets)
  const config = yield* completeConfig(`model ${model.qualifiedName}`, resolved)
  const fetch = yield* FetchHttpClient.Fetch
  const transport: FetchLike = resolved.route ? (input, init) => fetch(input, { ...init, redirect: "error" }) : fetch
  const selected = resolved.route?.remoteModel ? openRouterMessages(resolved.route.remoteModel) : factory
  const build = instantiate(selected, config, transport, state, `model ${model.qualifiedName}`, secrets)
  return factory.providerDefinition?.createFetch === undefined
    ? { lifetime: "shared" as const, provider: yield* build }
    : { lifetime: "perRequest" as const, build }
})
