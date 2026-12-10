import type {
  InspectedRequest,
  LLMProviderInterface,
  ModelCapabilities,
  ModelDefinition,
  ProviderFactoryWithOptions,
  ProviderModelInfo,
  ProviderModelsPage,
  ProviderModelsQuery,
  ProviderRequest,
  ThreadState,
  ToolArgs,
  ToolDefinition,
  ToolTenvs,
} from "@standardagents/spec"
import { Effect, Predicate } from "effect"
import { FetchHttpClient } from "effect/http"
import { failureOf, ProviderFailure } from "#runtime/execution/call.ts"
import { newSecrets } from "#runtime/execution/env.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { Loaded } from "#runtime/execution/turn.ts"
import { completeConfig, instantiate, providerFor, resolveFactoryConfig } from "#runtime/providers/config.ts"
import { modelsPage, stripAuthHeaders } from "#runtime/providers/http.ts"
import type { Registry } from "#runtime/registry/service.ts"

export interface ProviderCatalogClient {
  readonly identity: string
  readonly supportsModel: (modelId: string) => boolean
  readonly getIcon: (modelId?: string) => string | undefined
  readonly getModels: (filter?: string) => Effect.Effect<ProviderModelInfo[], ProviderFailure>
  readonly getModelsPage: (query?: ProviderModelsQuery) => Effect.Effect<ProviderModelsPage, ProviderFailure>
  readonly getModelCapabilities: (modelId: string) => Effect.Effect<ModelCapabilities | null, ProviderFailure>
  readonly getTools: (
    modelId?: string,
  ) => Effect.Effect<Record<string, ToolDefinition<unknown, ToolArgs | null, ToolTenvs | null>>, ProviderFailure>
}

// Infrastructure Providers: an extension is its own provider, never its base. A factory that is no extension names
// itself through the instances it builds.
export const providerIdentity = (factory: ProviderFactoryWithOptions): string => {
  const declared = factory.providerDefinition?.name
  if (declared !== undefined) {
    return declared
  }
  try {
    const instance: unknown = factory({ apiKey: "" })
    if (Predicate.isObject(instance) && typeof instance.name === "string") {
      return instance.name
    }
  } catch {
    // A factory that cannot build without credentials is named by its function.
  }
  return factory.name
}

// Inspection output is shown to people, so no credential header survives it and no known secret value either.
const redactInspection = (inspected: InspectedRequest, secrets: ReadonlySet<string>): InspectedRequest => {
  const headers = inspected.metadata?.headers
  const stripped =
    inspected.metadata === undefined
      ? inspected
      : {
          ...inspected,
          metadata: { ...inspected.metadata, ...(headers === undefined ? {} : { headers: stripAuthHeaders(headers) }) },
        }
  const redact = redactor(secrets)
  return mapStrings(stripped, redact, redact)
}

// Inspection and catalog errors cross a public boundary, so known credentials are removed from their messages too.
const redactFailure = (failure: ProviderFailure, secrets: Secrets): ProviderFailure => {
  if (secrets.values.size === 0) {
    return failure
  }
  const redact = redactor(secrets.values)
  const message = redact(failure.message)
  const origin = failure.origin === undefined ? undefined : redact(failure.origin)
  const upstream = failure.upstream === undefined ? undefined : redact(failure.upstream)
  if (message === failure.message && origin === failure.origin && upstream === failure.upstream) {
    return failure
  }
  return new ProviderFailure({
    message,
    code: failure.code,
    ...(failure.statusCode === undefined ? {} : { statusCode: failure.statusCode }),
    ...(failure.retryAfter === undefined ? {} : { retryAfter: failure.retryAfter }),
    ...(origin === undefined ? {} : { origin }),
    ...(upstream === undefined ? {} : { upstream }),
  })
}

// Infrastructure Providers, request-scoped overrides: inspection runs on an instance built for the executing thread.
export const inspectModelRequest = (
  model: Loaded<ModelDefinition>,
  request: ProviderRequest,
  state: ThreadState,
  secrets: Secrets,
): Effect.Effect<InspectedRequest, SetupError | ProviderFailure, Registry> =>
  Effect.gen(function* () {
    const setup = yield* providerFor(model, state, secrets)
    const provider = setup.lifetime === "shared" ? setup.provider : yield* setup.build
    const inspect = provider.inspectRequest?.bind(provider)
    if (inspect === undefined) {
      return yield* new SetupError({
        message: `The provider of model ${model.qualifiedName} does not support request inspection`,
      })
    }
    const inspected = yield* Effect.tryPromise({
      try: async () => inspect(request),
      catch: (cause) => redactFailure(failureOf(cause, provider), secrets),
    })
    return redactInspection(inspected, secrets.values)
  })

// An extension that overrides getModels without overriding getModelsPage inherits the base getModelsPage closure,
// which still queries the base listing. Page through the instance's getModels instead.
const pagesThroughGetModels = (factory: ProviderFactoryWithOptions): boolean => {
  const seen = new Set<object>()
  let current: ProviderFactoryWithOptions | undefined = factory
  while (current !== undefined && !seen.has(current)) {
    seen.add(current)
    const definition: ProviderFactoryWithOptions["providerDefinition"] = current.providerDefinition
    if (definition === undefined) {
      return false
    }
    if (definition.overrides?.getModelsPage !== undefined) {
      return false
    }
    if (definition.overrides?.getModels !== undefined) {
      return true
    }
    current = definition.baseProvider
  }
  return false
}

const catalogOf = (
  identity: string,
  provider: LLMProviderInterface,
  useGetModelsForPage: boolean,
  secrets: Secrets,
): ProviderCatalogClient => {
  const call = <A>(run: () => A | Promise<A>) =>
    Effect.tryPromise({
      try: async () => run(),
      catch: (cause) => redactFailure(failureOf(cause, provider), secrets),
    })
  const getModels = async (filter?: string) => (await provider.getModels?.(filter)) ?? []
  return {
    identity,
    supportsModel: (modelId) => provider.supportsModel?.(modelId) ?? true,
    getIcon: (modelId) => provider.getIcon?.(modelId),
    getModels: (filter) => call(async () => getModels(filter)),
    // A provider that only lists its models (or an extension that overrides only getModels) is paged after filtering.
    getModelsPage: (query) =>
      call(async () =>
        useGetModelsForPage || provider.getModelsPage === undefined
          ? modelsPage(getModels, query)
          : provider.getModelsPage(query),
      ),
    getModelCapabilities: (modelId) => call(async () => (await provider.getModelCapabilities?.(modelId)) ?? null),
    getTools: (modelId) => call(async () => (await provider.getTools?.(modelId)) ?? {}),
  }
}

// Specification Providers: catalog methods run without a thread, so the factory gets no context and no state.
export const queryProviderCatalog = (
  factory: ProviderFactoryWithOptions,
  secrets: Secrets = newSecrets(),
): Effect.Effect<ProviderCatalogClient, SetupError, Registry> =>
  Effect.gen(function* () {
    const initial = providerIdentity(factory)
    const label = `provider ${initial}`
    const config = yield* completeConfig(label, yield* resolveFactoryConfig(factory, secrets))
    const transport = yield* FetchHttpClient.Fetch
    const provider = yield* instantiate(factory, config, transport, undefined, label, secrets)
    const identity =
      factory.providerDefinition?.name ??
      (typeof provider.name === "string" && provider.name !== "" ? provider.name : initial)
    return catalogOf(identity, provider, pagesThroughGetModels(factory), secrets)
  })
