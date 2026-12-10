import type {
  InspectedRequest,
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
import { Effect } from "effect"
import type { ProviderFailure } from "#runtime/execution/call.ts"
import type { Secrets } from "#runtime/execution/env.ts"
import type { Loaded, SetupError } from "#runtime/execution/turn.ts"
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

export const providerIdentity = (_factory: ProviderFactoryWithOptions): string => {
  throw new Error("providerIdentity is not implemented yet (M7-1)")
}

export const inspectModelRequest = (
  _model: Loaded<ModelDefinition>,
  _request: ProviderRequest,
  _state: ThreadState,
  _secrets: Secrets,
): Effect.Effect<InspectedRequest, SetupError | ProviderFailure, Registry> =>
  Effect.die("inspectModelRequest is not implemented yet (M7-1)")

export const queryProviderCatalog = (
  _factory: ProviderFactoryWithOptions,
  _secrets?: Secrets,
): Effect.Effect<ProviderCatalogClient, SetupError, Registry> =>
  Effect.die("queryProviderCatalog is not implemented yet (M7-1)")
