import type { LLMProviderInterface, ProviderFactoryConfig, ProviderFactoryWithOptions } from "@standardagents/spec"

const notImplemented = (): never => {
  throw new Error("openrouter provider is not implemented yet (M7-1)")
}

export const openrouter: ProviderFactoryWithOptions = (_config: ProviderFactoryConfig): LLMProviderInterface =>
  notImplemented()
