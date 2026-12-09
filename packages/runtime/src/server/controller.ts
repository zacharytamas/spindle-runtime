import type { ControllerContext } from "@standardagents/spec"
import { Data } from "effect"

// Server design note rule 19: a controller's return converts once. A Response is sent as returned. Text, a byte stream,
// nothing, and any other value each get their own status and type. A value with no JSON text is the endpoint's failure.
class NotConvertible extends Data.TaggedError("NotConvertible") {}

export const converted = (value: unknown): Response => {
  if (value instanceof Response) {
    return value
  }
  if (typeof value === "string") {
    return new Response(value, { headers: { "content-type": "text/plain; charset=utf-8" } })
  }
  if (value instanceof ReadableStream) {
    return new Response(value, { headers: { "content-type": "application/octet-stream" } })
  }
  if (value === null || value === undefined) {
    return new Response(null, { status: 204 })
  }
  const text: unknown = JSON.stringify(value)
  if (typeof text !== "string") {
    throw new NotConvertible()
  }
  return new Response(text, { headers: { "content-type": "application/json" } })
}

// Rule 19: a controller's context. env holds Spindle's bindings, which the spec leaves to the runtime.
export const controllerContext = (
  base: Pick<ControllerContext, "req" | "caller" | "params">,
  env: { readonly threadId: string; readonly state: unknown },
  names: Pick<ControllerContext, "agentNames" | "promptNames" | "modelNames" | "handlerNames">,
): ControllerContext => ({ ...base, url: new URL(base.req.url), env: { ...env }, ...names })
