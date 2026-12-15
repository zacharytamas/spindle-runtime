import type { ProviderFactoryWithOptions } from "@standardagents/spec"
import type { Route } from "#runtime/providers/routes.ts"

export const OPENROUTER_URL = "https://openrouter.ai/api/v1"
export const OPENROUTER_KEY_ENV = "OPENROUTER_API_KEY"

// An installed agent can import a different copy of spindle-runtime than the CLI.
// Non-enumerable so copying a factory's public options does not opt another provider in.
const identity = Symbol.for("spindle-runtime/builtin-provider/v1")

export const identifyBuiltin = (factory: ProviderFactoryWithOptions, name: Route["provider"]) => {
  Object.defineProperty(factory, identity, { value: name })
}

export const builtinName = (factory: ProviderFactoryWithOptions): Route["provider"] | undefined => {
  if (factory.providerDefinition !== undefined) {
    return undefined
  }
  const name: unknown = Reflect.get(factory, identity)
  return name === "anthropic" || name === "openrouter" || name === "openai_compatible" ? name : undefined
}

export const routeKey = (provider: string, model: string) => `${provider}/${model}`

export const routeFor = (routes: ReadonlyMap<string, Route>, factory: ProviderFactoryWithOptions, model: unknown) => {
  if (routes.size === 0 || typeof model !== "string") {
    return undefined
  }
  const name = builtinName(factory)
  return name === undefined ? undefined : routes.get(routeKey(name, model))
}
