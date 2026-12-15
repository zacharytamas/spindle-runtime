import { Effect, Result } from "effect"
import { newSecrets } from "#runtime/execution/env.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { isDeclaredModel } from "#runtime/execution/turn.ts"
import { resolveConfig } from "#runtime/providers/config.ts"
import { builtinName } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { Registry } from "#runtime/registry/service.ts"

const origin = (value: unknown) => {
  if (typeof value === "string" && URL.canParse(value)) {
    return new URL(value).origin
  }
  return "-"
}

const credentialStatus = (config: Record<string, unknown>, missing: readonly string[], route: Route | undefined) => {
  if (route?.baseUrl && !route.apiKeyEnv) {
    return "none"
  }
  if (missing.length > 0) {
    return "missing"
  }
  return config.apiKey ? "configured" : "optional"
}

// Resolve slots without constructing providers, invoking hooks or querying a catalog.
export const routeReport = Effect.gen(function* () {
  const { definitions, configuration } = yield* Registry
  const unused = new Set(configuration.routes.values())
  const secrets = newSecrets()
  const rows: string[][] = []
  for (const definition of definitions) {
    if (!isDeclaredModel(definition) || typeof definition.value.model !== "string") {
      continue
    }
    const { provider, model } = definition.value
    const name = builtinName(provider)
    const label = definition.qualifiedName
    if (!name) {
      rows.push([label, provider.providerDefinition?.name ?? "unrecognized", model, "direct", "-", "provider-defined"])
      continue
    }
    const result = yield* Effect.result(resolveConfig(definition, secrets))
    if (Result.isFailure(result)) {
      rows.push([label, name, model, "-", "-", "unreadable"])
      continue
    }
    const { config, missing, route } = result.success
    if (route) {
      unused.delete(route)
    }
    rows.push([
      label,
      name,
      model,
      route?.via ?? "direct",
      origin(config.baseUrl),
      credentialStatus(config, missing, route),
    ])
  }
  for (const route of unused) {
    rows.push(["(unmatched)", route.provider, route.model, route.via, "-", "-"])
  }
  const clean = redactor(secrets.values)
  return rows.map((row) => row.map(clean))
})
