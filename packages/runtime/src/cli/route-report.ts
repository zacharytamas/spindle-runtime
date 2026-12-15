import { Effect, Result } from "effect"
import { newSecrets } from "#runtime/execution/env.ts"
import { mapStrings, redactor } from "#runtime/execution/redact.ts"
import { isDeclaredModel } from "#runtime/execution/turn.ts"
import { resolveConfig } from "#runtime/providers/config.ts"
import { builtinName } from "#runtime/providers/connection.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { Registry } from "#runtime/registry/service.ts"

const origin = (value: unknown) => {
  if (typeof value === "string" && URL.canParse(value)) {
    return new URL(value).origin
  }
  return null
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

export interface RouteRow {
  readonly kind: "direct" | "routed" | "unmatched"
  readonly definition: string | null
  readonly provider: string
  readonly model: string
  readonly wireModel: string | null
  readonly connection: string | null
  readonly origin: string | null
  readonly credentials: "configured" | "optional" | "missing" | "none" | "provider-defined" | "unreadable" | null
}

// Resolve slots without constructing providers, invoking hooks or querying a catalog.
export const routeReport = Effect.gen(function* () {
  const { definitions, configuration } = yield* Registry
  const unused = new Set(configuration.routes.values())
  const secrets = newSecrets()
  const rows: RouteRow[] = []
  for (const definition of definitions) {
    if (!isDeclaredModel(definition) || typeof definition.value.model !== "string") {
      continue
    }
    const { provider, model } = definition.value
    const name = builtinName(provider)
    const label = definition.qualifiedName
    if (!name) {
      rows.push({
        kind: "direct",
        definition: label,
        provider: provider.providerDefinition?.name ?? "unrecognized",
        model,
        wireModel: null,
        connection: null,
        origin: null,
        credentials: "provider-defined",
      })
      continue
    }
    const result = yield* Effect.result(resolveConfig(definition, secrets))
    const resolved = Result.isFailure(result) ? undefined : result.success
    const route = configuration.routeFor(definition)
    if (route) {
      unused.delete(route)
    }
    rows.push({
      kind: route ? "routed" : "direct",
      definition: label,
      provider: name,
      model,
      wireModel: route?.remoteModel ?? model,
      connection: route?.via ?? null,
      origin: origin(resolved ? resolved.config.baseUrl : route?.baseUrl),
      credentials: resolved ? credentialStatus(resolved.config, resolved.missing, route) : "unreadable",
    })
  }
  for (const route of unused) {
    rows.push({
      kind: "unmatched",
      definition: null,
      provider: route.provider,
      model: route.model,
      wireModel: route.remoteModel ?? route.model,
      connection: route.via,
      origin: null,
      credentials: null,
    })
  }
  const clean = redactor(secrets.values)
  return rows.map(({ kind, credentials, ...fields }): RouteRow => ({ kind, ...mapStrings(fields, clean), credentials }))
})
