import type { ProviderExecutedToolResult, ProviderFinishReason, ProviderUsagePricing } from "@standardagents/spec"
import { Context, Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type { Database } from "#runtime/store/database.ts"

export type ModelCallStatus = "running" | "succeeded" | "rejected" | "error"
export type CostSource = "provider_cost" | "provider_pricing" | "static_model" | "metadata"

export interface ModelCallError {
  readonly message: string
  readonly code?: string
  readonly statusCode?: number
  readonly origin?: string
  readonly upstream?: string
}

export interface ModelCallRecord {
  readonly id: string
  readonly threadId: string
  readonly flowId: string
  readonly step: number
  readonly attempt: number
  readonly candidateIndex: number
  readonly modelDefinition: string
  readonly providerName: string
  readonly modelId: string
  readonly status: ModelCallStatus
  readonly finishReason: ProviderFinishReason | null
  readonly promptTokens: number | null
  readonly completionTokens: number | null
  readonly totalTokens: number | null
  readonly reasoningTokens: number | null
  readonly cachedTokens: number | null
  readonly costUsd: number | null
  readonly costSource: CostSource | null
  readonly pricing: ProviderUsagePricing | null
  readonly providerToolsCount: number
  readonly providerTools: readonly ProviderExecutedToolResult[] | null
  readonly imagesCount: number
  readonly error: ModelCallError | null
  readonly rejected: string | null
  readonly metadata: Record<string, unknown> | null
  readonly metadataError: string | null
  readonly createdAt: number
  readonly updatedAt: number
}

export interface RecordModelCallAttempt {
  readonly id: string
  readonly threadId: string
  readonly flowId: string
  readonly step: number
  readonly attempt: number
  readonly candidateIndex?: number
  readonly modelDefinition: string
  readonly providerName: string
  readonly modelId: string
  readonly secrets?: ReadonlySet<string>
}

export interface SettleModelCallAttempt {
  readonly threadId?: string
  readonly status: Exclude<ModelCallStatus, "running">
  readonly finishReason?: ProviderFinishReason | null
  readonly promptTokens?: number | null
  readonly completionTokens?: number | null
  readonly totalTokens?: number | null
  readonly reasoningTokens?: number | null
  readonly cachedTokens?: number | null
  readonly costUsd?: number | null
  readonly costSource?: CostSource | null
  readonly pricing?: ProviderUsagePricing | null
  readonly providerToolsCount?: number
  readonly providerTools?: readonly ProviderExecutedToolResult[] | null
  readonly imagesCount?: number
  readonly error?: ModelCallError | null
  readonly rejected?: string | null
  readonly secrets?: ReadonlySet<string>
}

export interface UpdateModelCallMetadata {
  readonly threadId?: string
  readonly metadata?: Record<string, unknown> | null
  readonly metadataError?: string | null
  readonly costUsd?: number | null
  readonly costSource?: "metadata" | null
  readonly secrets?: ReadonlySet<string>
}

const unimplemented = (): Effect.Effect<never, SqlError> => Effect.die(new Error("ModelCallStore not implemented"))

export const makeModelCallStore = (_db: Database) => ({
  recordAttempt: (_entry: RecordModelCallAttempt): Effect.Effect<boolean, SqlError> => unimplemented(),
  settleAttempt: (_callId: string, _update: SettleModelCallAttempt): Effect.Effect<boolean, SqlError> =>
    unimplemented(),
  updateMetadata: (_callId: string, _update: UpdateModelCallMetadata): Effect.Effect<boolean, SqlError> =>
    unimplemented(),
  listByThread: (_threadId: string): Effect.Effect<readonly ModelCallRecord[], SqlError> => unimplemented(),
  listByFlow: (_flowId: string): Effect.Effect<readonly ModelCallRecord[], SqlError> => unimplemented(),
})

export class ModelCallStore extends Context.Service<ModelCallStore, ReturnType<typeof makeModelCallStore>>()(
  "spindle/ModelCallStore",
) {}
