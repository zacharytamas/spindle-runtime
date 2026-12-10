import type { ProviderRequest, ProviderUsage } from "@standardagents/spec"
import type { CostSource } from "#runtime/store/ModelCallStore.ts"

export interface ComputedCost {
  readonly costUsd: number | null
  readonly costSource: CostSource | null
}

export interface ModelPriceRates {
  readonly inputPrice?: number | undefined
  readonly outputPrice?: number | undefined
  readonly cachedPrice?: number | undefined
}

export const computeModelCallCost = (
  _usage: ProviderUsage,
  _model: ModelPriceRates,
  _metadata?: Readonly<Record<string, unknown>> | null,
): ComputedCost => {
  throw new Error("computeModelCallCost not implemented")
}

export const estimateRequestTokens = (_request: Pick<ProviderRequest, "messages" | "tools">): number => {
  throw new Error("estimateRequestTokens not implemented")
}
