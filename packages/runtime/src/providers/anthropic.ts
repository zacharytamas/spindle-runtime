import type { LLMProviderInterface, ProviderFactoryConfig, ProviderFactoryWithOptions } from "@standardagents/spec"

const notImplemented = (): never => {
  throw new Error("anthropic provider is not implemented yet (M7-1)")
}

export const anthropic: ProviderFactoryWithOptions = (_config: ProviderFactoryConfig): LLMProviderInterface =>
  notImplemented()
