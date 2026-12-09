import { Data, Effect, Predicate } from "effect"
import { HttpServerResponse } from "effect/http"
import { bootRequest, describeRequest } from "#runtime/execution/bootstrap.ts"

// Server design note rules 2 and 45 to 46: the runtime's variables routes, which answer GET and POST at
// {prefix}/threads/{parentId}/variables/{requestId} after rule 3 admitted the caller and rule 5 read the body. No body
// this module writes echoes a name or value the caller sent.

type BootstrapCode = "route_not_found" | "invalid_variables" | "env_request_conflict" | "env_request_expired"
class BootstrapRefused extends Data.TaggedError("BootstrapRefused")<{
  readonly code: BootstrapCode
  // Fix round 2, F1: the names the answer leaves missing, which only the graph names and the caller never sent.
  readonly missing?: readonly string[]
}> {}

const refuse = (code: BootstrapCode) => Effect.fail(new BootstrapRefused({ code }))

// Rule 46: the body is { values: Record<string, string> }. Anything else is no value map, which the request refuses
// whole once it stands.
const valuesOf = (bytes: Uint8Array): Readonly<Record<string, string>> | undefined => {
  try {
    const body: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))
    const values = Predicate.isObject(body) && !Array.isArray(body) ? body.values : undefined
    if (!Predicate.isObject(values) || Array.isArray(values)) {
      return undefined
    }
    const entries = Object.entries(values)
    const strings = entries.filter((entry): entry is [string, string] => typeof entry[1] === "string")
    return strings.length === entries.length ? Object.fromEntries(strings) : undefined
  } catch {
    return undefined
  }
}

// An unknown, consumed or expired request is no resource to GET. POST tells a replay or an owner change from a deadline.
const endedCode = (ended: "unknown" | "conflict" | "expired", method: string): BootstrapCode => {
  if (ended === "unknown" || method === "GET") {
    return "route_not_found"
  }
  return ended === "expired" ? "env_request_expired" : "env_request_conflict"
}

export const variables = (method: string, parentId: string, requestId: string, bytes: Uint8Array) =>
  Effect.gen(function* () {
    if (method === "GET") {
      const described = yield* describeRequest(parentId, requestId)
      if (typeof described === "string") {
        return yield* refuse(endedCode(described, method))
      }
      return HttpServerResponse.jsonUnsafe(described, { status: 200 })
    }
    const booted = yield* bootRequest(parentId, requestId, valuesOf(bytes)).pipe(
      Effect.catchTags({
        InvalidValues: () => refuse("invalid_variables"),
        // Fix round 2, F1: an answer can switch on an edge that needs more names. The request stays pending for them.
        SubagentEnvRequired: ({ missing }) =>
          Effect.fail(new BootstrapRefused({ code: "invalid_variables", missing: [...missing] })),
        // Another live instance holds the relationship's cap, so this create cannot happen now. Nothing was written.
        SubagentMaxInstances: () => refuse("env_request_conflict"),
      }),
    )
    if (typeof booted === "string") {
      return yield* refuse(endedCode(booted, method))
    }
    return HttpServerResponse.jsonUnsafe({ reference: booted.reference }, { status: 201 })
  })
