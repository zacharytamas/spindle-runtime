import type { ThreadEndpointAuth } from "@standardagents/spec"
import { Effect } from "effect"
import type { Callback } from "#runtime/execution/callback.ts"
import { atRest } from "#runtime/execution/thread-state.ts"
import { ThreadSupervisor } from "#runtime/execution/ThreadSupervisor.ts"
import { namespaceOf } from "#runtime/registry/definition.ts"
import type { Kind } from "#runtime/registry/definition.ts"
import type { Endpoint } from "#runtime/registry/endpoints.ts"
import { Registry } from "#runtime/registry/service.ts"
import { controllerContext, converted } from "#runtime/server/controller.ts"
import type { Thread } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export interface Invocation {
  readonly endpoint: Endpoint
  readonly request: Request
  readonly thread: Thread
  readonly params: Record<string, string>
  readonly auth: ThreadEndpointAuth
  // Rule 6: the handle's token, which the request's scope expires.
  readonly token: Callback
}

class NotResponse extends Error {}

const asResponse = (value: unknown) => {
  if (value instanceof Response) {
    return value
  }
  throw new NotResponse()
}

// Starts the package code when the caller waits for it. A synchronous throw rejects like an asynchronous one.
const settle = (call: () => unknown, convert: (value: unknown) => Response) => () =>
  new Promise<unknown>((resolve) => resolve(call())).then(convert)

const namesOf = ({ definitions }: Registry["Service"], kind: Kind) => [
  ...new Set(definitions.filter((d) => d.kind === kind && Object.hasOwn(d, "value")).map((d) => d.qualifiedName)),
]

// Server design note rules 18 to 20: a handler runs at rest, with execution null and its writes fenced on the request's
// token, and redacts with what the thread's tree classified. A controller gets the same state in its env. Defect 13: an
// effect it names resolves in the endpoint's own namespace.
export const invoke = Effect.fnUntraced(function* invoke({
  endpoint,
  request,
  thread,
  params,
  auth,
  token,
}: Invocation) {
  const classified = yield* ThreadStore.use((store) => store.classified(thread.id))
  const control = (yield* ThreadSupervisor).control(thread.id)
  const secrets = new Set(classified)
  const options = { learn: true, callback: token, secrets, namespace: namespaceOf(endpoint) }
  const { state } = yield* atRest(thread, control, options)
  if (!endpoint.controller) {
    return settle(() => endpoint.value(request, state, params, auth), asResponse)
  }
  const registry = yield* Registry
  const names = {
    agentNames: namesOf(registry, "agent"),
    promptNames: namesOf(registry, "prompt"),
    modelNames: namesOf(registry, "model"),
    handlerNames: namesOf(registry, "handler"),
  }
  const context = controllerContext(
    { req: request, caller: auth.caller, params },
    { threadId: thread.id, state },
    names
  )
  return settle(() => endpoint.value(context), converted)
})
