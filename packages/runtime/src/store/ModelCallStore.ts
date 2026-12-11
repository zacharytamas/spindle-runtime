import type { ProviderExecutedToolResult, ProviderFinishReason, ProviderUsagePricing } from "@standardagents/spec"
import { Context, Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type * as Statement from "effect/sql/Statement"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import { nowMicros, unyielding } from "#runtime/store/database.ts"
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

interface Row {
  readonly id: string
  readonly thread_id: string
  readonly flow_id: string
  readonly step: number
  readonly attempt: number
  readonly candidate_index: number
  readonly model_definition: string
  readonly provider_name: string
  readonly model_id: string
  readonly status: ModelCallStatus
  readonly finish_reason: ProviderFinishReason | null
  readonly prompt_tokens: number | null
  readonly completion_tokens: number | null
  readonly total_tokens: number | null
  readonly reasoning_tokens: number | null
  readonly cached_tokens: number | null
  readonly cost_usd: number | null
  readonly cost_source: CostSource | null
  readonly pricing_json: string | null
  readonly provider_tools_count: number
  readonly provider_tools_json: string | null
  readonly images_count: number
  readonly error_json: string | null
  readonly rejected: string | null
  readonly metadata_json: string | null
  readonly metadata_error: string | null
  readonly created_at: number
  readonly updated_at: number
}

const parsed = <A>(text: string | null): A | null => (text === null ? null : (JSON.parse(text) as A))

const recordOf = (row: Row): ModelCallRecord => ({
  id: row.id,
  threadId: row.thread_id,
  flowId: row.flow_id,
  step: row.step,
  attempt: row.attempt,
  candidateIndex: row.candidate_index,
  modelDefinition: row.model_definition,
  providerName: row.provider_name,
  modelId: row.model_id,
  status: row.status,
  finishReason: row.finish_reason,
  promptTokens: row.prompt_tokens,
  completionTokens: row.completion_tokens,
  totalTokens: row.total_tokens,
  reasoningTokens: row.reasoning_tokens,
  cachedTokens: row.cached_tokens,
  costUsd: row.cost_usd,
  costSource: row.cost_source,
  pricing: parsed(row.pricing_json),
  providerToolsCount: row.provider_tools_count,
  providerTools: parsed(row.provider_tools_json),
  imagesCount: row.images_count,
  error: parsed(row.error_json),
  rejected: row.rejected,
  metadata: parsed(row.metadata_json),
  metadataError: row.metadata_error,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
})

const normalizedJson = (value: unknown): unknown => {
  const serialized = toJson(value)
  if (serialized === undefined) {
    return undefined
  }
  try {
    return JSON.parse(serialized) as unknown
  } catch {
    return undefined
  }
}

// Design note section 2: every text and JSON column is redacted with the run's secrets before SQLite sees it.
const redacting = (secrets: ReadonlySet<string> | undefined) => {
  const redact = secrets === undefined || secrets.size === 0 ? (text: string) => text : redactor(secrets)
  return {
    textRequired: redact,
    text: (value: string | null | undefined) => (value === undefined || value === null ? null : redact(value)),
    json: (value: unknown) => {
      if (value === undefined || value === null) {
        return null
      }
      const normalized = normalizedJson(value)
      return normalized === undefined ? null : (toJson(mapStrings(normalized, redact, redact)) ?? null)
    },
  }
}

const toJson = (value: unknown) => {
  try {
    return JSON.stringify(value)
  } catch {
    return undefined
  }
}

const orNull = <A>(value: A | null | undefined) => value ?? null

// Every write lands only on a thread that is live when the statement runs, so a late write after a deletion's mark or
// purge is a clean no-op. Each write is one statement, which SQLite runs as its own transaction.
export const makeModelCallStore = ({ sql }: Database) => {
  const live = (thread: Statement.Fragment) =>
    sql`EXISTS (SELECT 1 FROM threads t WHERE t.id = ${thread} AND t.deleting_at IS NULL AND t.purged_at IS NULL)`
  const attempt = (callId: string, threadId: string | undefined) =>
    sql`id = ${callId}${threadId === undefined ? sql`` : sql` AND thread_id = ${threadId}`} AND ${live(sql`model_calls.thread_id`)}`
  const list = (where: Statement.Fragment) =>
    unyielding(
      Effect.map(sql<Row>`SELECT * FROM model_calls WHERE ${where} ORDER BY created_at ASC, id ASC`, (rows) =>
        rows.map(recordOf),
      ),
    )
  return {
    recordAttempt: (entry: RecordModelCallAttempt): Effect.Effect<boolean, SqlError> =>
      unyielding(
        Effect.gen(function* () {
          const redact = redacting(entry.secrets)
          const now = yield* nowMicros
          const rows = yield* sql`INSERT INTO model_calls (id, thread_id, flow_id, step, attempt, candidate_index,
              model_definition, provider_name, model_id, status, created_at, updated_at)
            SELECT ${entry.id}, ${entry.threadId}, ${entry.flowId}, ${entry.step}, ${entry.attempt},
              ${entry.candidateIndex ?? 0}, ${redact.textRequired(entry.modelDefinition)},
              ${redact.textRequired(entry.providerName)}, ${redact.textRequired(entry.modelId)},
              'running', ${now}, ${now}
            WHERE ${live(sql`${entry.threadId}`)} RETURNING id`
          return rows.length > 0
        }),
      ),
    // A provider bill outranks a metadata cost whichever lands first. Lower-priority pricing keeps a metadata cost.
    settleAttempt: (callId: string, update: SettleModelCallAttempt): Effect.Effect<boolean, SqlError> =>
      unyielding(
        Effect.gen(function* () {
          const redact = redacting(update.secrets)
          const source = orNull(update.costSource)
          const keep = sql`(${source} IS NOT 'provider_cost' AND cost_source IS 'metadata')`
          const rows = yield* sql`UPDATE model_calls SET status = ${update.status},
              finish_reason = ${orNull(update.finishReason)}, prompt_tokens = ${orNull(update.promptTokens)},
              completion_tokens = ${orNull(update.completionTokens)}, total_tokens = ${orNull(update.totalTokens)},
              reasoning_tokens = ${orNull(update.reasoningTokens)}, cached_tokens = ${orNull(update.cachedTokens)},
              cost_usd = CASE WHEN ${keep} THEN cost_usd ELSE ${orNull(update.costUsd)} END,
              cost_source = CASE WHEN ${keep} THEN cost_source ELSE ${source} END,
              pricing_json = ${redact.json(update.pricing)}, provider_tools_count = ${update.providerToolsCount ?? 0},
              provider_tools_json = ${redact.json(update.providerTools)}, images_count = ${update.imagesCount ?? 0},
              error_json = ${redact.json(update.error)}, rejected = ${redact.text(update.rejected)},
              updated_at = ${yield* nowMicros}
            WHERE ${attempt(callId, update.threadId)} RETURNING id`
          return rows.length > 0
        }),
      ),
    updateMetadata: (callId: string, update: UpdateModelCallMetadata): Effect.Effect<boolean, SqlError> =>
      unyielding(
        Effect.gen(function* () {
          const redact = redacting(update.secrets)
          const cost = update.costSource === "metadata" && typeof update.costUsd === "number" ? update.costUsd : null
          const keep = sql`(${cost} IS NULL OR cost_source IS 'provider_cost')`
          const rows = yield* sql`UPDATE model_calls SET metadata_json = ${redact.json(update.metadata)},
              metadata_error = ${redact.text(update.metadataError)},
              cost_usd = CASE WHEN ${keep} THEN cost_usd ELSE ${cost} END,
              cost_source = CASE WHEN ${keep} THEN cost_source ELSE 'metadata' END,
              updated_at = ${yield* nowMicros}
            WHERE ${attempt(callId, update.threadId)} RETURNING id`
          if (rows.length === 0 && update.threadId !== undefined) {
            const [thread] = yield* sql`SELECT 1 FROM threads WHERE ${live(sql`${update.threadId}`)}`
            if (thread !== undefined) {
              yield* Effect.logWarning(`Model call ${callId} is missing on live thread ${update.threadId}`)
            }
          }
          return rows.length > 0
        }),
      ),
    listByThread: (threadId: string): Effect.Effect<readonly ModelCallRecord[], SqlError> =>
      list(sql`thread_id = ${threadId}`),
    listByFlow: (flowId: string): Effect.Effect<readonly ModelCallRecord[], SqlError> => list(sql`flow_id = ${flowId}`),
  }
}

export class ModelCallStore extends Context.Service<ModelCallStore, ReturnType<typeof makeModelCallStore>>()(
  "spindle/ModelCallStore",
) {}
