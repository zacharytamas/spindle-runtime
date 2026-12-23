import { Clock, Data, Duration, Effect, Exit, Fiber, Function, Latch, Option, Scope, Stream } from "effect"
import { HttpServerRequest, HttpServerResponse } from "effect/http"
import { Callback } from "#runtime/execution/callback.ts"
import { beforeDeadline, sleepUntil } from "#runtime/execution/deadline.ts"
import type { Endpoint } from "#runtime/registry/endpoints.ts"
import { Registry } from "#runtime/registry/service.ts"
import { agentList } from "#runtime/server/api/agents.ts"
import { threadDelete } from "#runtime/server/api/delete.ts"
import { fileRead } from "#runtime/server/api/files.ts"
import { messageDelete, messagesRead } from "#runtime/server/api/messages.ts"
import { modelCallHistory } from "#runtime/server/api/model-calls.ts"
import { sendMessage } from "#runtime/server/api/send.ts"
import { sharedSkills } from "#runtime/server/api/skills.ts"
import { threadStop } from "#runtime/server/api/stop.ts"
import { threadCreate, threadRead, threadUpdate } from "#runtime/server/api/thread.ts"
import { threadList } from "#runtime/server/api/threads.ts"
import type { Policy } from "#runtime/server/auth.ts"
import { callerOf, scoped, threadAccess, threadUser } from "#runtime/server/auth.ts"
import { variables } from "#runtime/server/bootstrap.ts"
import type { Streams } from "#runtime/server/connections.ts"
import { makeStreams } from "#runtime/server/connections.ts"
import { ENDPOINT_TIMEOUT_MS, MAX_BODY } from "#runtime/server/defaults.ts"
import { invoke } from "#runtime/server/endpoint.ts"
import { threadPath } from "#runtime/server/match.ts"
import { passThrough } from "#runtime/server/response.ts"
import type { ClientRoute, DeleteRoute, RuntimeRoute, SkillsRoute, StreamRoute } from "#runtime/server/routes.ts"
import { adminRoute, clientRoute, dispatch } from "#runtime/server/routes.ts"
import { prepareStream, runStream, streamCaller } from "#runtime/server/stream.ts"
import { issueTicket } from "#runtime/server/tickets.ts"
import type { KeyCaller } from "#runtime/store/keys.ts"
import type { Thread } from "#runtime/store/model.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"

export interface RequestOptions {
  readonly prefix?: string
  readonly maxBody?: number
  readonly endpointTimeoutMs?: number
  readonly policy?: Policy
  // Client API design note rules 28 to 31: the server's stream slots and tickets.
  readonly streams?: Streams
}

// Rules 3 and 12: every refusal carries its fixed text, and no runtime body echoes the request or a thrown error.
const REFUSALS = {
  invalid_path: [400, "Invalid thread path."],
  route_not_found: [404, "Route not found."],
  unauthenticated: [401, "Authentication required."],
  thread_not_found: [404, "Thread not found."],
  forbidden: [403, "Thread access denied."],
  body_timeout: [408, "Request body timed out."],
  body_too_large: [413, "Request body too large."],
  endpoint_failed: [500, "Endpoint failed."],
  endpoint_timeout: [504, "Endpoint timed out."],
  internal_error: [500, "Internal server error."],
  // Client API design note rule 29: a stream request that is not a valid WebSocket upgrade, and one past --max-streams.
  invalid_upgrade: [400, "WebSocket upgrade required."],
  too_many_streams: [503, "Too many open streams."],
  // Client API sections 11, 13, and 14 and design note rule 22: the message and file routes' own refusals.
  invalid_query: [400, "Invalid query."],
  message_not_found: [404, "Message not found."],
  message_busy: [409, "Message has an open tool call."],
  file_not_found: [404, "File not found."],
  // Client API section 12 item 3: a send to a terminated thread.
  thread_terminated: [423, "Thread is terminated."],
  // Client API design note rules 9 and 15: a body the route's schema refuses, and an id outside the creatable set.
  invalid_body: [400, "Invalid request body."],
  agent_not_found: [404, "Agent not found."],
  // Server design note rules 45 and 46: the bootstrap's own refusals.
  invalid_variables: [400, "Invalid variable values."],
  env_request_conflict: [409, "Variable request can no longer be completed."],
  env_request_expired: [410, "Variable request expired."],
  // M7 design note rule 17: PATCH or DELETE of a name the shared skill library does not hold.
  skill_not_found: [404, "Skill not found."],
} as const
type Code = keyof typeof REFUSALS

class Refused extends Data.TaggedError("Refused")<{ readonly code: Code }> {}

// A handler's rejection, whose value the runtime never reads.
class Rejected extends Data.TaggedError("Rejected") {}

// Bootstrap fix round 2, F1: a POST that leaves names missing lists them, as GET would.
const refusal = (code: Code, missing?: readonly string[]) => {
  const [status, message] = REFUSALS[code]
  return HttpServerResponse.jsonUnsafe({ error: { code, message, ...(missing && { missing }) } }, { status })
}

// Rule 4: the WHATWG parse of the request target resolves dot segments and reads \ as /.
const urlOf = (request: HttpServerRequest.HttpServerRequest) => {
  try {
    return new URL(request.originalUrl)
  } catch {
    return Option.getOrUndefined(HttpServerRequest.toURL(request))
  }
}

// Rule 3 (a) and (b): the path, then the route for the method.
const locate = (request: HttpServerRequest.HttpServerRequest, prefix: string) =>
  Effect.gen(function* () {
    const url = urlOf(request)
    if (url === undefined) {
      return yield* new Refused({ code: "invalid_path" })
    }
    const path = threadPath(url.pathname, prefix, request.originalUrl, request.method)
    if (path.kind === "outside") {
      const admin = adminRoute(request.method, url.pathname, prefix, request.originalUrl)
      if (admin !== undefined) {
        if (admin.kind === "invalid") {
          return yield* new Refused({ code: "invalid_path" })
        }
        return { url, admin }
      }
      const client = clientRoute(request.method, url.pathname, prefix)
      if (client === undefined) {
        return yield* new Refused({ code: "route_not_found" })
      }
      return { url, client }
    }
    if (path.kind === "invalid") {
      return yield* new Refused({ code: "invalid_path" })
    }
    // Rule 2 and Client API design note rule 5: a reserved path takes a runtime route or none, before any package route.
    const upgrade = request.headers.upgrade !== undefined
    const found = dispatch(request.method, path.segments, (yield* Registry).endpoints, upgrade)
    if (found === undefined) {
      return yield* new Refused({ code: "route_not_found" })
    }
    return { url, threadId: path.threadId, ...found }
  })

// Client API design note rule 6: a tombstone is missing.
const liveThread = (threadId: string) =>
  Effect.gen(function* () {
    const thread = yield* ThreadStore.use((store) => store.getThread(threadId)).pipe(
      Effect.catchTag("ThreadNotFound", () => Effect.fail(new Refused({ code: "thread_not_found" }))),
    )
    if (thread.purgedAt !== null) {
      return yield* new Refused({ code: "thread_not_found" })
    }
    return thread
  })

// Rule 27 (B10): a DELETE also reaches an unfinished deletion whose row an ancestor's deletion removed, with the owner
// that deletion recorded, so its retry can complete.
const deletable = (threadId: string) =>
  Effect.catchTag(liveThread(threadId), "Refused", (refused) =>
    Effect.flatMap(
      ThreadStore.use((store) => store.unfinishedDeletion(threadId)),
      (recorded) =>
        recorded === undefined ? Effect.fail(refused) : Effect.succeed({ id: threadId, owner: recorded.owner }),
    ),
  )

// Rule 3 (c) to (e): an authenticated route answers 401 before the thread lookup, so an anonymous caller learns nothing
// about thread ids. Client API design note rule 7: the scoped policy decides access.
const admit = <T extends Pick<Thread, "id" | "owner">, E, R>(
  route: Endpoint | RuntimeRoute | StreamRoute | DeleteRoute,
  caller: KeyCaller | null,
  policy: Policy,
  lookup: Effect.Effect<T, E, R>,
) =>
  Effect.gen(function* () {
    if (route.access === "authenticated" && caller === null) {
      return yield* new Refused({ code: "unauthenticated" })
    }
    const thread = yield* lookup
    const access = threadAccess(policy, caller, thread)
    if (route.access === "authenticated" && !access) {
      return yield* new Refused({ code: "forbidden" })
    }
    return { thread, auth: { caller: threadUser(caller), threadAccess: access } }
  })

// Rule 5: the whole body is read and counted against the cap before any package code runs. A declared length over the
// cap is refused without reading, and a body that grows past it is no longer read.
const intake = (request: HttpServerRequest.HttpServerRequest, max: number) =>
  Effect.gen(function* () {
    const declared = request.headers["content-length"]
    if (declared !== undefined && Number(declared) > max) {
      return yield* new Refused({ code: "body_too_large" })
    }
    const chunks: Uint8Array[] = []
    let size = 0
    yield* Stream.runForEach(request.stream, (chunk) => {
      size += chunk.byteLength
      if (size > max) {
        return Effect.fail(new Refused({ code: "body_too_large" }))
      }
      chunks.push(chunk)
      return Effect.void
    }).pipe(Effect.catchTag("HttpServerError", Effect.die))
    const bytes = new Uint8Array(size)
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.byteLength
    }
    return bytes
  })

// Rule 6: one owner for the request's lifetime. Closing it expires the handle's token, then aborts req.signal unless
// the request completed. The request's scope closes it, once the response body ends, on a disconnect, or at shutdown,
// and the deadline closes it at once, the body's included. M4-22: the adapter closes the request's scope with a failure
// exactly when the request did not complete, so req.signal aborts on a disconnect, at shutdown, and at the deadline, and
// stays unaborted after a response that was sent whole. The handler's settlement expires the token alone. M4-3b fix
// round 1, F8: the token carries the request's absolute deadline and its signal, so a direct run the handle starts ends
// with the request. M4-3b fix round 3: and the clock, so the token is live only while the clock is before that deadline.
const owner = (deadlineNanos: bigint) =>
  Effect.gen(function* () {
    const scope = yield* Scope.fork(yield* Effect.scope, "sequential")
    const controller = new AbortController()
    // Node stops forwarding an abort to a Request's own signal once the Request is collected. A handler that returned a
    // stream may keep only a listener on that signal, so this finalizer keeps the Request until the scope closes.
    const held: Request[] = []
    yield* Scope.addFinalizerExit(scope, (exit) =>
      Effect.sync(() => {
        if (Exit.isFailure(exit)) {
          controller.abort()
        }
        held.length = 0
      }),
    )
    const token = new Callback(deadlineNanos, controller.signal, yield* Clock.Clock)
    yield* Scope.addFinalizer(
      scope,
      Effect.sync(() => token.expire()),
    )
    return { signal: controller.signal, token, held, close: Scope.close(scope, Exit.interrupt()) }
  })

class BodyTimedOut extends Data.TaggedError("BodyTimedOut") {}

// Rule 6 and M4-3b fix rounds 1 and 2, F7: the deadline holds until the response body ends, and expire ends it. The
// package's body passes through a Web stream that forwards each read as it settles. On expiry the stream errors, which
// cancels the package's body and makes the transport end the transfer incomplete. M4-3b fix round 4: a read that
// settles once the clock has reached the deadline is never forwarded, whatever it holds, so a body whose last chunk or
// end crosses the deadline ends incomplete even when no timer has fired yet. It calls overdue instead.
const deadlined = (body: ReadableStream<Uint8Array>, past: () => boolean, overdue: () => void) => {
  const reader = body.getReader()
  let expire = Function.constVoid
  const stream = new ReadableStream<Uint8Array>({
    start: (controller) => {
      expire = () => {
        controller.error(new BodyTimedOut())
        reader.cancel().catch(Function.constVoid)
      }
    },
    pull: (controller) =>
      reader.read().then((next) => {
        if (past()) {
          return overdue()
        }
        return next.done ? controller.close() : controller.enqueue(next.value)
      }),
    cancel: (reason) => reader.cancel(reason),
  })
  return { stream: Stream.fromReadableStream({ evaluate: () => stream, onError: (cause) => cause }), expire }
}

// Rule 5: the handler gets a new Web Request of the accepted bytes, never the adapter's request object.
const accepted = (request: HttpServerRequest.HttpServerRequest, url: URL, bytes: Uint8Array, signal: AbortSignal) =>
  new Request(url.href, {
    method: request.method,
    headers: Object.entries(request.headers),
    ...(request.method !== "GET" && request.method !== "HEAD" && { body: bytes }),
    signal,
  })

// A Response the runtime will not send: its body is cancelled, so a package stream's cancel runs, and never read.
const cancelBody = (response: Response) => {
  response.body?.cancel().catch(Function.constVoid)
}
const discard = (response: Response) => Effect.sync(() => cancelBody(response))

// A promise cannot be cancelled. One that settles after its wait ended, at the deadline or at a disconnect, has its
// value discarded, and its rejection is caught and reported with fixed text. M4-3b fix round 3: this continuation owns
// a late Response, so the body of one first produced after the wait ended is cancelled as soon as it appears.
const settled = (start: () => Promise<Response>, late: () => void) =>
  Effect.callback<Response, Rejected>((resume) => {
    let waiting = true
    start().then(
      (response) => (waiting ? resume(Effect.succeed(response)) : cancelBody(response)),
      () => (waiting ? resume(Effect.fail(new Rejected())) : late()),
    )
    return Effect.sync(() => {
      waiting = false
    })
  })

// Rule 16: a log line holds the route key, the thread id, the status, and a fixed reason.
const logged = (label: string, code: Code) =>
  Effect.andThen(Effect.logWarning(`${label} status ${REFUSALS[code][0]} ${code}`), Effect.fail(new Refused({ code })))

// Rule 3 (g) and rule 20: a Response is sent as returned. A throw or another value is endpoint_failed, and a handler
// that has not settled by the deadline is endpoint_timeout. M4-3b fix round 1, F13: a late rejection's log line holds
// the status the caller got, or that the caller left before any. M4-3b fix round 2, F8: the deadline decides the status
// when the result is accepted, so a handler or controller that a timer settled after it, such as a direct tool's
// inherited timer that fired before the request's own, answers 504, and its Response's body is cancelled unread. M4-3b
// fix round 3: the wait ends when the monotonic clock reaches the deadline, never at an early platform alarm.
const respond = Effect.fnUntraced(function* (
  invocation: Omit<Parameters<typeof invoke>[0], "token">,
  own: Effect.Success<ReturnType<typeof owner>>,
  deadline: bigint,
) {
  const label = `endpoint ${invocation.endpoint.key} thread ${invocation.thread.id}`
  const services = yield* Effect.context<never>()
  let disposition = "disconnected"
  const lateLine = Effect.suspend(() => Effect.logWarning(`${label} ${disposition} late_endpoint_rejection`))
  const start = yield* invoke({ ...invocation, token: own.token })
  const timedOut = () => {
    disposition = `status ${REFUSALS.endpoint_timeout[0]}`
  }
  const outcome = yield* beforeDeadline(
    Effect.exit(settled(start, () => Effect.runForkWith(services)(lateLine))),
    deadline,
    (late) => Effect.andThen(Effect.sync(timedOut), Exit.isSuccess(late) ? discard(late.value) : lateLine),
  ).pipe(Effect.ensuring(Effect.sync(() => own.token.expire())))
  if (Option.isNone(outcome)) {
    timedOut()
    yield* own.close
    return yield* logged(label, "endpoint_timeout")
  }
  if (Exit.isFailure(outcome.value)) {
    return yield* logged(label, "endpoint_failed")
  }
  const response = outcome.value.value
  if (response.body === null) {
    return passThrough(response, undefined)
  }
  // One wait for the whole body, which the body's end stops, and the request's scope too if the body is never sent. The
  // deadline's timer or a read that settles past it ends the wait.
  const clock = yield* Clock.Clock
  const overdue = Latch.makeUnsafe()
  const body = deadlined(
    response.body,
    () => clock.monotonicTimeNanosUnsafe() >= deadline,
    () => overdue.openUnsafe(),
  )
  const expiry = yield* Effect.forkScoped(
    Effect.gen(function* () {
      yield* Effect.raceFirst(sleepUntil(deadline), overdue.await)
      yield* own.close
      yield* Effect.logWarning(`${label} status ${response.status} endpoint_timeout`)
      body.expire()
    }),
  )
  return passThrough(response, Stream.ensuring(body.stream, Fiber.interrupt(expiry)))
})

// Client API design note rule 5: a runtime route's handler, after rule 3 admitted the caller and read the body.
const runtime = (
  route: RuntimeRoute,
  { url, params }: { readonly url: URL; readonly params: Record<string, string> },
  method: string,
  thread: Thread,
  bytes: Uint8Array,
  deadline: bigint,
) => {
  switch (route.runtime) {
    case "thread": {
      return threadRead(thread)
    }
    case "update": {
      return threadUpdate(thread.id, bytes).pipe(
        Effect.catchTags({
          ThreadNotFound: () => Effect.fail(new Refused({ code: "thread_not_found" })),
          // Client API design note rule 26: a marked thread answers as a client send to it does.
          ThreadDeleting: () => Effect.fail(new Refused({ code: "thread_terminated" })),
        }),
      )
    }
    case "variables": {
      return variables(method, thread.id, params.id ?? "", bytes)
    }
    case "messages": {
      return messagesRead(thread.id, url.searchParams)
    }
    case "send": {
      return sendMessage(thread, bytes, deadline).pipe(
        Effect.catchTag("SendLate", () => logged(`POST messages thread ${thread.id}`, "endpoint_timeout")),
      )
    }
    case "message": {
      return messageDelete(thread.id, params.messageId ?? "")
    }
    case "file": {
      return fileRead(thread.id, params["*"] ?? "", deadline)
    }
    case "stop": {
      return threadStop(thread.id, bytes, deadline).pipe(
        Effect.catchTag("StopLate", () => logged(`POST stop thread ${thread.id}`, "endpoint_timeout")),
      )
    }
    default: {
      return route.runtime satisfies never
    }
  }
}

// Client API design note rule 29: the stream reserves its slot before any asynchronous check, then keeps rule 6's order
// with the caller a ticket or the header names, bounded by the HTTP request deadline until the upgrade is accepted.
// The slot counts until the socket closes.
const stream = (
  request: HttpServerRequest.HttpServerRequest,
  found: { readonly url: URL; readonly threadId: string; readonly route: StreamRoute },
  streams: Streams,
  policy: Policy,
  deadline: bigint,
) => {
  const slot = streams.reserve(found.threadId)
  if (slot === undefined) {
    return Effect.fail(new Refused({ code: "too_many_streams" }))
  }
  return Effect.gen(function* () {
    const initial = yield* beforeDeadline(
      Effect.gen(function* () {
        const caller = yield* streamCaller(request, found.url, streams)
        const { thread } = yield* admit(found.route, caller, policy, liveThread(found.threadId))
        // Client API design note rule 26 (B1): a marked thread opens no stream.
        if (thread.deletingAt !== null) {
          return yield* new Refused({ code: "thread_not_found" })
        }
        if (caller !== null) {
          slot.hash = caller.hash
        }
        return yield* prepareStream(request, found.url, found.threadId)
      }),
      deadline,
    )
    if (Option.isNone(initial)) {
      return yield* logged(`GET stream thread ${found.threadId}`, "endpoint_timeout")
    }
    if (slot.revoked) {
      return yield* new Refused({ code: "unauthenticated" })
    }
    if (slot.fenced) {
      return yield* new Refused({ code: "thread_not_found" })
    }
    return yield* runStream(request, slot, initial.value, streams.hub)
  }).pipe(Effect.ensuring(Effect.sync(() => streams.release(slot))))
}

// Client API sections 4, 5, 6, and 7: a route outside any thread keeps rule 3's order without the thread's steps. The caller
// is checked before the body is read.
const outside = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  client: ClientRoute,
  maxBody: number,
  deadline: bigint,
  streams: Streams,
  prefix: string,
) {
  const caller = yield* callerOf(request.headers.authorization)
  if (caller === null) {
    return yield* new Refused({ code: "unauthenticated" })
  }
  const bytes = yield* beforeDeadline(intake(request, maxBody), deadline)
  if (Option.isNone(bytes)) {
    return yield* new Refused({ code: "body_timeout" })
  }
  if (client === "agents") {
    return yield* agentList(url.searchParams.get("primary") === "true")
  }
  if (client === "list") {
    return yield* threadList(caller, url.searchParams)
  }
  if (client === "ticket") {
    return yield* issueTicket(streams.tickets, caller, bytes.value, prefix)
  }
  const created = yield* threadCreate(caller, bytes.value, deadline).pipe(
    Effect.catchTag("CreateLate", () => logged("POST threads", "endpoint_timeout")),
  )
  // Rule 20: the root's hooks end at the deadline and its children keep their start, so a late root answers 504.
  if ((yield* Clock.monotonicTimeNanos) >= deadline) {
    return yield* logged("POST threads", "endpoint_timeout")
  }
  return created
})

// M7 rules 13 and 17: billed cost and the shared skill library are for an administrator alone. The caller is checked
// before any body, thread, or skill is read, and every other key gets the same 403 whether its target exists or not.
const adminCaller = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest) {
  const caller = yield* callerOf(request.headers.authorization)
  if (caller === null) {
    return yield* new Refused({ code: "unauthenticated" })
  }
  if (caller.scope !== "admin") {
    return yield* new Refused({ code: "forbidden" })
  }
})

const adminHistory = Effect.fnUntraced(function* (request: HttpServerRequest.HttpServerRequest, threadId: string) {
  yield* adminCaller(request)
  const thread = yield* liveThread(threadId)
  if (thread.deletingAt !== null) {
    return yield* new Refused({ code: "thread_not_found" })
  }
  return yield* modelCallHistory(threadId)
})

const adminSkills = Effect.fnUntraced(function* (
  request: HttpServerRequest.HttpServerRequest,
  url: URL,
  route: SkillsRoute,
  maxBody: number,
  deadline: bigint,
) {
  yield* adminCaller(request)
  const bytes = yield* beforeDeadline(intake(request, maxBody), deadline)
  if (Option.isNone(bytes)) {
    return yield* new Refused({ code: "body_timeout" })
  }
  return yield* sharedSkills(request.method, route, url.searchParams, bytes.value)
})

const answered = (code: Code, missing?: readonly string[]) => Effect.succeed(refusal(code, missing))

// A failure of the runtime itself, which the log reports with fixed text alone.
const internal = Effect.andThen(Effect.logError("request status 500 internal_error"), answered("internal_error"))

export const requestApp = (options: RequestOptions = {}) => {
  const prefix = options.prefix ?? ""
  const maxBody = options.maxBody ?? MAX_BODY
  // M4-3b fix round 2: Duration rounds a fractional number of milliseconds to whole nanoseconds before any bigint holds it.
  const timeout = Duration.toNanosUnsafe(Duration.millis(options.endpointTimeoutMs ?? ENDPOINT_TIMEOUT_MS))
  const policy = options.policy ?? scoped
  const streams = options.streams ?? makeStreams()
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    // Rule 20: one monotonic deadline from the request's arrival covers the intake, the handler and the response body.
    const deadline = (yield* Clock.monotonicTimeNanos) + timeout
    const found = yield* locate(request, prefix)
    if ("admin" in found) {
      return yield* found.admin.kind === "model_calls"
        ? adminHistory(request, found.admin.threadId)
        : adminSkills(request, found.url, found.admin, maxBody, deadline)
    }
    if (found.client !== undefined) {
      return yield* outside(request, found.url, found.client, maxBody, deadline, streams, prefix)
    }
    if ("runtime" in found.route && found.route.runtime === "stream") {
      return yield* stream(request, { ...found, route: found.route }, streams, policy, deadline)
    }
    const caller = yield* callerOf(request.headers.authorization)
    // M4-3b fix rounds 2 and 3, F8: a body that finished at or after the deadline is late too, so no handler starts
    // past it, and an early platform alarm never refuses one that arrives in time.
    const accept = Effect.flatMap(
      beforeDeadline(intake(request, maxBody), deadline),
      Effect.fromOption(() => new Refused({ code: "body_timeout" })),
    )
    if ("runtime" in found.route && found.route.runtime === "delete") {
      yield* admit(found.route, caller, policy, deletable(found.threadId))
      yield* accept
      return yield* threadDelete(found.threadId, streams, deadline).pipe(
        Effect.catchTags({
          DeleteLate: () => logged(`DELETE thread ${found.threadId}`, "endpoint_timeout"),
          ThreadNotFound: () => Effect.fail(new Refused({ code: "thread_not_found" })),
        }),
      )
    }
    const { thread, auth } = yield* admit(found.route, caller, policy, liveThread(found.threadId))
    const bytes = yield* accept
    if ("runtime" in found.route) {
      return yield* runtime(found.route, found, request.method, thread, bytes, deadline)
    }
    const own = yield* owner(deadline)
    const fresh = accepted(request, found.url, bytes, own.signal)
    own.held.push(fresh)
    const invocation = { endpoint: found.route, request: fresh, thread, params: found.params, auth }
    return yield* respond(invocation, own, deadline)
  }).pipe(
    Effect.catchTags({
      Refused: ({ code }) => answered(code),
      BootstrapRefused: ({ code, missing }) => answered(code, missing),
      MessageRefused: ({ code }) => answered(code),
      FileReadRefused: ({ code }) => answered(code),
      SendRefused: ({ code }) => answered(code),
      StopBody: () => answered("invalid_body"),
      InvalidBody: () => answered("invalid_body"),
      InvalidPathname: () => answered("invalid_body"),
      StreamRefused: ({ code }) => answered(code),
      AgentNotFound: () => answered("agent_not_found"),
      SkillRefused: ({ code }) => answered(code),
    }),
    Effect.catch(() => internal),
    Effect.catchDefect(() => internal),
    Effect.interruptible,
  )
}
