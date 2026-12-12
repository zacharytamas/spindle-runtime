import type {
  LLMProviderInterface,
  ProviderErrorCode,
  ProviderExecutedToolResult,
  ProviderFinishReason,
  ProviderReasoningDetail,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderUsage,
  ResponseSummary,
} from "@standardagents/spec"
import { Data, Effect, Exit, Predicate, Schedule, Scope, Stream } from "effect"
import type { Fiber } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import type { AttemptDraft } from "#runtime/execution/live.ts"
import type { SetupError } from "#runtime/execution/turn.ts"
import { isTimeout, providerErrorCode } from "#runtime/providers/errors.ts"
import { readStreamResponseId } from "#runtime/providers/http.ts"
import { describeCause } from "#runtime/untrusted.ts"

export class ProviderFailure extends Data.TaggedError("ProviderFailure")<{
  readonly message: string
  readonly code: ProviderErrorCode
  readonly statusCode?: number
  readonly retryAfter?: number
  readonly origin?: string
  readonly upstream?: string
}> {
  get retryable() {
    return this.code === "rate_limit" || this.code === "server_error" || this.code === "timeout"
  }
}

class ResponseRejected extends Data.TaggedError("ResponseRejected")<{ readonly message: string }> {}

// Providers SHOULD attribute their errors, and the runtime MAY attribute the request boundary when they do not.
// An error with no code, or with the code unknown, that a timeout caused is the timeout of Providers section 7.1.
export const failureOf = (cause: unknown, provider: LLMProviderInterface): ProviderFailure => {
  const fields = Predicate.isObject(cause) ? cause : {}
  const number = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : undefined)
  const statusCode = number(fields.statusCode)
  const retryAfter = number(fields.retryAfter)
  const upstream = typeof fields.upstream === "string" ? fields.upstream : undefined
  const code = providerErrorCode(fields.code)
  return new ProviderFailure({
    message: describeCause(cause),
    code: code === "unknown" && isTimeout(cause) ? "timeout" : code,
    origin: typeof fields.origin === "string" ? fields.origin : `provider:${provider.name}`,
    ...(statusCode === undefined ? {} : { statusCode }),
    ...(retryAfter === undefined ? {} : { retryAfter }),
    ...(upstream === undefined ? {} : { upstream }),
  })
}

interface StreamedCall {
  readonly id: string
  name: string
  argumentsText: string
  arguments: Record<string, unknown> | undefined
  extraContent: Record<string, unknown> | undefined
}

interface Finish {
  readonly finishReason: ProviderFinishReason
  readonly usage: ProviderUsage
}

export interface ModelResponse {
  content: string | null
  reasoning: string | null
  reasoningDetails: ProviderReasoningDetail[] | undefined
  readonly calls: Map<string, StreamedCall>
  readonly images: Set<number>
  providerTools: number
  // Rule 10: what the provider ran server-side, logged and never run locally.
  readonly providerToolResults: ProviderExecutedToolResult[]
  finish: Finish | undefined
  // Infrastructure Providers, response metadata: the ID this attempt's stream reported, for getResponseMetadata.
  responseId?: string | undefined
  // Client API design note rule 36: the accepted attempt's draft, which storing the response ends.
  draft?: AttemptDraft | undefined
}

export interface ModelCall {
  readonly step: number
  readonly attempt: number
  readonly model: string
  finishReason?: ProviderFinishReason
  usage?: ProviderUsage
  // Providers section 7: origin and upstream are for logs, so each attempt keeps them, a recovered one included.
  error?: Pick<ProviderFailure, "message" | "code" | "statusCode" | "origin" | "upstream">
  rejected?: string
  images?: number
  providerTools?: number
  metadata?: Record<string, unknown> | null
  metadataError?: string
}

// Keep raw providerToolResults scoped per ModelCall attempt so RunOutcome never exposes unredacted payloads.
const capturedToolResults = new WeakMap<ModelCall, readonly ProviderExecutedToolResult[]>()

export const providerToolResultsOf = (log: ModelCall): readonly ProviderExecutedToolResult[] | undefined =>
  capturedToolResults.get(log)

const callOf = (response: ModelResponse, id: string): StreamedCall => {
  let call = response.calls.get(id)
  if (call === undefined) {
    call = { id, name: "", argumentsText: "", arguments: undefined, extraContent: undefined }
    response.calls.set(id, call)
  }
  return call
}

const recordProviderTool = (
  response: ModelResponse,
  providerToolIds: Set<string>,
  result: ProviderExecutedToolResult,
  log: ModelCall,
) => {
  const { id } = result
  if (typeof id === "string" && id !== "") {
    if (providerToolIds.has(id)) {
      return
    }
    providerToolIds.add(id)
  }
  response.providerTools += 1
  response.providerToolResults.push(result)
  log.providerTools = response.providerTools
  capturedToolResults.set(log, response.providerToolResults)
}

const webSearchResult = (result: Extract<ProviderStreamChunk, { type: "web-search-done" }>["result"]) =>
  ({
    name: "web_search",
    id: result.id,
    status: result.status === "searching" ? "in_progress" : result.status,
    ...(result.actions === undefined ? {} : { result: { actions: result.actions } }),
  }) satisfies ProviderExecutedToolResult

// One chunk at a time, so that a hook can observe a call as it starts and as its arguments arrive.
const applyChunk = (
  response: ModelResponse,
  chunk: ProviderStreamChunk,
  providerToolIds: Set<string>,
  log: ModelCall,
): ProviderFailure | undefined => {
  switch (chunk.type) {
    case "content-delta": {
      response.content = (response.content ?? "") + chunk.delta
      return
    }
    case "reasoning-delta": {
      response.reasoning = (response.reasoning ?? "") + chunk.delta
      return
    }
    case "tool-call-start": {
      const call = callOf(response, chunk.id)
      if (call.name === "") {
        call.name = chunk.name
      }
      if (chunk.extraContent !== undefined) {
        call.extraContent = chunk.extraContent
      }
      return
    }
    case "tool-call-delta": {
      callOf(response, chunk.id).argumentsText += chunk.argumentsDelta
      return
    }
    case "tool-call-done": {
      const call = callOf(response, chunk.id)
      if (Predicate.isObject(chunk.arguments)) {
        call.arguments = chunk.arguments
      }
      if (chunk.extraContent !== undefined) {
        call.extraContent = chunk.extraContent
      }
      return
    }
    case "image-done": {
      response.images.add(chunk.index)
      log.images = response.images.size
      return
    }
    case "provider-tool-done": {
      recordProviderTool(response, providerToolIds, chunk.tool, log)
      return
    }
    case "web-search-done": {
      recordProviderTool(response, providerToolIds, webSearchResult(chunk.result), log)
      return
    }
    case "finish": {
      response.finish = { finishReason: chunk.finishReason, usage: chunk.usage }
      if (chunk.reasoningDetails !== undefined) {
        response.reasoningDetails = chunk.reasoningDetails
      }
      return
    }
    case "error": {
      return new ProviderFailure({ message: chunk.error, code: providerErrorCode(chunk.code) })
    }
    default: {
      break
    }
  }
}

// Reads a call's argument text as it streams and returns the value of one top-level argument as soon as that value
// is complete, before the rest of the call arrives. Each character is read once.
export const argumentWatcher = (key: string) => {
  let text = ""
  let depth = 0
  let inString = false
  let escaped = false
  let phase: "key" | "colon" | "value" | "string" | "scalar" | "nested" | "after" = "key"
  let start = 0
  let name: unknown
  const complete = (end: number) => {
    if (name !== key) {
      return undefined
    }
    try {
      return { value: JSON.parse(text.slice(start, end)) as unknown }
    } catch {
      return { value: undefined }
    }
  }
  const advanceInString = (char: string, index: number): { readonly value: unknown } | undefined => {
    if (escaped) {
      escaped = false
      return undefined
    }
    if (char === "\\") {
      escaped = true
      return undefined
    }
    if (char !== '"') {
      return undefined
    }
    inString = false
    if (depth === 1 && phase === "key") {
      try {
        name = JSON.parse(text.slice(start, index + 1))
      } catch {
        name = undefined
      }
      phase = "colon"
      return undefined
    }
    if (depth === 1 && phase === "string") {
      phase = "after"
      return complete(index + 1)
    }
    return undefined
  }
  const finishScalar = (char: string, index: number, space: boolean) => {
    if (depth !== 1 || phase !== "scalar" || (char !== "," && char !== "}" && !space)) {
      return undefined
    }
    const found = complete(index)
    if (found !== undefined) {
      return found
    }
    phase = "after"
    return undefined
  }
  const advanceTopLevel = (char: string, index: number, space: boolean) => {
    if (depth !== 1) {
      return
    }
    if (phase === "colon" && char === ":") {
      phase = "value"
    } else if (char === ",") {
      phase = "key"
    } else if (phase === "value" && !space) {
      start = index
      phase = "scalar"
    }
  }
  const advanceOutsideString = (char: string, index: number): { readonly value: unknown } | undefined => {
    const space = char.trim() === ""
    const scalar = finishScalar(char, index, space)
    if (scalar !== undefined) {
      return scalar
    }
    if (char === '"') {
      inString = true
      if (depth === 1 && (phase === "key" || phase === "value")) {
        start = index
        if (phase === "value") {
          phase = "string"
        }
      }
      return undefined
    }
    if (char === "{" || char === "[") {
      if (depth === 1 && phase === "value") {
        start = index
        phase = "nested"
      }
      depth += 1
      return undefined
    }
    if (char === "}" || char === "]") {
      depth -= 1
      if (depth === 1 && phase === "nested") {
        phase = "after"
        return complete(index + 1)
      }
      return undefined
    }
    advanceTopLevel(char, index, space)
    return undefined
  }
  return (delta: string): { readonly value: unknown } | undefined => {
    const from = text.length
    text += delta
    for (let index = from; index < text.length; index++) {
      const char = text[index] ?? ""
      const found = inString ? advanceInString(char, index) : advanceOutsideString(char, index)
      if (found !== undefined) {
        return found
      }
    }
    return undefined
  }
}

// Hooks section 5.1 and Tools section 7. The loop observes each call as it streams.
export interface StreamedCalls {
  readonly progressArgument: (toolName: string) => string | undefined
  readonly started: (call: StreamedCall, progress: string | undefined) => Effect.Effect<void>
  readonly abandoned: (calls: Iterable<StreamedCall>) => Effect.Effect<void>
}

// A call without a progress argument starts when its name is known. A call with one starts when that argument is
// complete, or when the call is done or the stream finishes without it.
const startCalls = (
  response: ModelResponse,
  chunk: ProviderStreamChunk,
  hooks: StreamedCalls,
  started: StreamedCall[],
  watchers: Map<string, (delta: string) => { readonly value: unknown } | undefined>,
) =>
  Effect.gen(function* () {
    const start = (call: StreamedCall, progress: unknown) => {
      started.push(call)
      return hooks.started(call, typeof progress === "string" ? progress : undefined)
    }
    if (chunk.type === "finish") {
      for (const call of response.calls.values()) {
        if (!started.includes(call)) {
          yield* start(call, undefined)
        }
      }
      return
    }
    if (chunk.type !== "tool-call-start" && chunk.type !== "tool-call-delta" && chunk.type !== "tool-call-done") {
      return
    }
    const call = response.calls.get(chunk.id)
    if (call === undefined || call.name === "" || started.includes(call)) {
      return
    }
    const argument = hooks.progressArgument(call.name)
    if (argument === undefined) {
      return yield* start(call, undefined)
    }
    if (chunk.type === "tool-call-done") {
      return yield* start(call, call.arguments?.[argument])
    }
    let watch = watchers.get(call.id)
    let found: { readonly value: unknown } | undefined
    if (watch === undefined) {
      watch = argumentWatcher(argument)
      watchers.set(call.id, watch)
      found = watch(call.argumentsText)
    } else if (chunk.type === "tool-call-delta") {
      found = watch(chunk.argumentsDelta)
    }
    if (found !== undefined) {
      yield* start(call, found.value)
    }
  })

// Rule 36: content and reasoning deltas go out as the draft's chunks, through its online redactors.
const sendDelta = (draft: AttemptDraft | undefined, chunk: ProviderStreamChunk) => {
  if (draft === undefined) {
    return Effect.void
  }
  if (chunk.type === "content-delta") {
    return draft.delta("message_chunk", chunk.delta)
  }
  return chunk.type === "reasoning-delta" ? draft.delta("reasoning_chunk", chunk.delta) : Effect.void
}

const streamResponse = (
  provider: LLMProviderInterface,
  request: ProviderRequest,
  hooks: StreamedCalls | undefined,
  started: StreamedCall[],
  draft: AttemptDraft | undefined,
  log: ModelCall,
) =>
  Effect.gen(function* () {
    // Start closing the iterator first, but let the failed attempt abort even if return() is still pending.
    const attempt = yield* Effect.acquireRelease(
      Effect.sync(() => new AbortController()),
      (controller, exit) => (Exit.isSuccess(exit) ? Effect.void : Effect.sync(() => controller.abort())),
    )
    const cleanup = yield* Effect.acquireRelease(Scope.make(), (scope, exit) =>
      Effect.forkDetach(Scope.close(scope, exit), { startImmediately: true }),
    )
    const scoped = attempt.signal
    const signal = request.signal === undefined ? scoped : AbortSignal.any([request.signal, scoped])
    const onError = (cause: unknown) => failureOf(cause, provider)
    const attemptRequest: ProviderRequest = { ...request, signal }
    const iterable = yield* Effect.tryPromise({ try: () => provider.stream(attemptRequest), catch: onError })
    const response: ModelResponse = {
      content: null,
      reasoning: null,
      reasoningDetails: undefined,
      calls: new Map(),
      images: new Set(),
      providerTools: 0,
      providerToolResults: [],
      finish: undefined,
      responseId: undefined,
      draft,
    }
    const providerToolIds = new Set<string>()
    const watchers = new Map<string, (delta: string) => { readonly value: unknown } | undefined>()
    const pull = Stream.toPull(Stream.fromAsyncIterable(iterable, onError))
    yield* Stream.runForEach(Stream.fromPull(Scope.provide(pull, cleanup)), (chunk) => {
      const failure = applyChunk(response, chunk, providerToolIds, log)
      if (chunk.type === "finish") {
        response.responseId = readStreamResponseId(chunk) ?? response.responseId
      }
      if (failure !== undefined) {
        return Effect.fail(failure)
      }
      const calls = hooks === undefined ? Effect.void : startCalls(response, chunk, hooks, started, watchers)
      return Effect.andThen(sendDelta(draft, chunk), calls)
    })
    response.responseId ??=
      readStreamResponseId(iterable) ?? readStreamResponseId(attemptRequest) ?? readStreamResponseId(signal)
    const { finish } = response
    // A stream cut off before its finish chunk is an incomplete response, retried like a server error.
    if (finish === undefined) {
      return yield* new ProviderFailure({
        message: "The provider stream ended without a finish chunk",
        code: "server_error",
        origin: `provider:${provider.name}`,
      })
    }
    return { ...response, finish }
  }).pipe(Effect.scoped)

const generatedCalls = (response: ModelResponse, generated: ProviderResponse) => {
  for (const call of generated.toolCalls ?? []) {
    response.calls.set(call.id, {
      id: call.id,
      name: call.name,
      argumentsText: JSON.stringify(call.arguments ?? {}),
      arguments: Predicate.isObject(call.arguments) ? call.arguments : undefined,
      extraContent: call.extraContent,
    })
  }
}

const responseIdOf = (metadata: ProviderResponse["metadata"]) => {
  const id = metadata?.responseId ?? metadata?.requestId
  return typeof id === "string" ? id : undefined
}

// Rule 8: a model that does not stream answers through generate. Its calls start, and its text reaches the draft, as
// one chunk each once the response arrives.
const generateResponse = (
  provider: LLMProviderInterface,
  request: ProviderRequest,
  hooks: StreamedCalls | undefined,
  started: StreamedCall[],
  draft: AttemptDraft | undefined,
  log: ModelCall,
) =>
  Effect.gen(function* () {
    const generated = yield* Effect.tryPromise({
      try: (scoped) =>
        provider.generate({
          ...request,
          signal: request.signal === undefined ? scoped : AbortSignal.any([request.signal, scoped]),
        }),
      catch: (cause) => failureOf(cause, provider),
    })
    const response: ModelResponse = {
      content: generated.content ?? null,
      reasoning: generated.reasoning ?? null,
      reasoningDetails: generated.reasoningDetails,
      calls: new Map(),
      images: new Set((generated.images ?? []).map((_, index) => index)),
      providerTools: 0,
      providerToolResults: [],
      finish: { finishReason: generated.finishReason, usage: generated.usage },
      responseId: responseIdOf(generated.metadata),
      draft,
    }
    if (response.images.size > 0) {
      log.images = response.images.size
    }
    const ids = new Set<string>()
    for (const result of generated.providerTools ?? []) {
      recordProviderTool(response, ids, result, log)
    }
    generatedCalls(response, generated)
    if (generated.finishReason !== "error") {
      if (draft !== undefined && response.reasoning) {
        yield* draft.delta("reasoning_chunk", response.reasoning)
      }
      if (draft !== undefined && response.content) {
        yield* draft.delta("message_chunk", response.content)
      }
      for (const call of response.calls.values()) {
        started.push(call)
        const argument = hooks?.progressArgument(call.name)
        const progress = argument === undefined ? undefined : call.arguments?.[argument]
        yield* hooks?.started(call, typeof progress === "string" ? progress : undefined) ?? Effect.void
      }
    }
    return { ...response, finish: { finishReason: generated.finishReason, usage: generated.usage } }
  })

export interface CallContext<R = never> {
  readonly scope?: Scope.Scope
  readonly stopped: () => boolean
  readonly waitForStop: Effect.Effect<void>
  readonly step: number
  // Yields the provider for one backend request. Infrastructure Providers, Per-request Transport: an extension
  // with createFetch is built again for every request, and a retry is a request.
  readonly provider: Effect.Effect<LLMProviderInterface, SetupError>
  readonly retries: number
  readonly toolChoice: "auto" | "none" | "required" | undefined
  readonly calls: ModelCall[]
  readonly pending: Fiber.Fiber<void>[]
  readonly record: (detail: string) => Effect.Effect<void>
  readonly streamed?: StreamedCalls
  // Client API design note rule 36: opens one attempt's draft, undefined while no server serves the thread.
  readonly draft?: Effect.Effect<AttemptDraft | undefined, never, R>
  // Rule 8: false sends the request through generate.
  readonly streaming?: boolean
  readonly attempts?: AttemptLog
}

const violation = (response: ModelResponse, toolChoice: CallContext["toolChoice"]) => {
  const tools = response.calls.size + response.providerTools
  if (toolChoice === "required" && tools === 0) {
    return "The prompt requires a tool call and the model returned none"
  }
  if (toolChoice === "none" && tools > 0) {
    return "The prompt sets toolChoice to none and the model called a tool"
  }
  if (tools === 0 && response.images.size === 0 && (response.content ?? "").trim() === "") {
    return "The model returned nothing, with no text and no tool call,"
  }
  return undefined
}

// getResponseMetadata runs beside the loop. The execution settles first, then joins the fiber before it reports.
const fetchMetadata = (
  provider: LLMProviderInterface,
  summary: ResponseSummary,
  log: ModelCall,
  sink: AttemptSink | undefined,
) => {
  const getResponseMetadata = provider.getResponseMetadata?.bind(provider)
  if (getResponseMetadata === undefined) {
    return Effect.void
  }
  return Effect.tryPromise({
    try: (signal) => getResponseMetadata(summary, signal),
    catch: (cause) => describeCause(cause),
  }).pipe(
    Effect.timeoutOption("30 seconds"),
    Effect.match({
      onFailure: (message) => {
        log.metadataError = message
      },
      onSuccess: (option) => {
        if (option._tag === "Some") {
          log.metadata = option.value
        } else {
          log.metadataError = "getResponseMetadata did not settle within 30 seconds"
        }
      },
    }),
    Effect.andThen(Effect.suspend(() => sink?.metadata(log) ?? Effect.void)),
  )
}

// Rule 11: what records one attempt durably. begin runs before the request is sent, and the first settle wins.
export interface AttemptSink {
  readonly settled: () => boolean
  readonly settle: (log: ModelCall, response: ModelResponse | undefined) => Effect.Effect<void>
  readonly metadata: (log: ModelCall) => Effect.Effect<void>
}

export interface AttemptLog {
  readonly begin: (log: ModelCall, provider: LLMProviderInterface) => Effect.Effect<AttemptSink | undefined, SqlError>
}

// One request to the provider, under its attempt's draft. An accepted response flushes the draft's redactors, so every
// chunk precedes the stored record (rule 39).
const attemptOnce = (
  context: Pick<CallContext<never>, "streamed" | "scope" | "pending" | "toolChoice" | "streaming">,
  provider: LLMProviderInterface,
  request: ProviderRequest,
  log: ModelCall,
  attempt: number,
  draft: AttemptDraft | undefined,
  sink: AttemptSink | undefined,
) =>
  Effect.gen(function* () {
    const started: StreamedCall[] = []
    const abandon = () =>
      started.length === 0 || context.streamed === undefined ? Effect.void : context.streamed.abandoned(started)
    const respond = context.streaming === false ? generateResponse : streamResponse
    const response = yield* respond(provider, request, context.streamed, started, draft, log).pipe(
      Effect.onInterrupt(abandon),
      Effect.tapError((failure) =>
        Effect.gen(function* () {
          yield* abandon()
          const { message, code, statusCode, origin, upstream } = failure
          log.error = {
            message,
            code,
            ...(statusCode === undefined ? {} : { statusCode }),
            ...(origin === undefined ? {} : { origin }),
            ...(upstream === undefined ? {} : { upstream }),
          }
          yield* sink?.settle(log, undefined) ?? Effect.void
        }),
      ),
    )
    const { finish } = response
    log.finishReason = finish.finishReason
    log.usage = finish.usage
    if (response.images.size > 0) {
      log.images = response.images.size
    }
    if (response.providerTools > 0) {
      log.providerTools = response.providerTools
      capturedToolResults.set(log, response.providerToolResults)
    }
    const summary: ResponseSummary = {
      ...(response.responseId === undefined ? {} : { responseId: response.responseId }),
      model: request.model,
      finishReason: finish.finishReason,
      usage: {
        promptTokens: finish.usage.promptTokens,
        completionTokens: finish.usage.completionTokens,
        totalTokens: finish.usage.totalTokens,
      },
    }
    const metadata = fetchMetadata(provider, summary, log, sink)
    context.pending.push(yield* context.scope ? Effect.forkIn(metadata, context.scope) : Effect.forkChild(metadata))
    if (finish.finishReason === "error") {
      const origin = `provider:${provider.name}`
      const failure = new ProviderFailure({
        message: "The provider finished the response with an error",
        code: "unknown",
        origin,
      })
      log.error = { message: failure.message, code: failure.code, origin }
      yield* sink?.settle(log, response) ?? Effect.void
      yield* abandon()
      return yield* failure
    }
    const rejected = violation(response, context.toolChoice)
    if (rejected === undefined) {
      yield* draft?.flush ?? Effect.void
      yield* sink?.settle(log, response) ?? Effect.void
      return response
    }
    log.rejected = rejected
    yield* sink?.settle(log, response) ?? Effect.void
    yield* abandon()
    return yield* new ResponseRejected({ message: `${rejected} after ${attempt} requests` })
  })

// An attempt cut off before it settled ends as an error, so its row never stays running.
// The sink settles once, so this is a no-op after the attempt settled.
const interrupted = (log: ModelCall, sink: AttemptSink | undefined) => {
  if (sink === undefined || sink.settled()) {
    return Effect.void
  }
  if (log.error === undefined && log.rejected === undefined) {
    log.error = { message: "The attempt was interrupted before it settled", code: "unknown" }
  }
  return sink.settle(log, undefined)
}

export const callModel = Effect.fn("callModel")(function* <R>(context: CallContext<R>, request: ProviderRequest) {
  const requestOnce = Effect.gen(function* () {
    const attempt = (yield* Schedule.CurrentMetadata).attempt + 1
    if (context.stopped()) {
      return undefined
    }
    const provider = yield* context.provider
    yield* context.record(`${provider.name} ${request.model} attempt ${attempt}`)
    if (context.stopped()) {
      return undefined
    }
    const log: ModelCall = { step: context.step, attempt, model: request.model }
    type Ticket =
      | { readonly kind: "untracked" }
      | { readonly kind: "refused" }
      | { readonly kind: "recorded"; readonly sink: AttemptSink }
    const acquire: Effect.Effect<Ticket, SqlError> = context.attempts
      ? Effect.map(context.attempts.begin(log, provider), (sink): Ticket =>
          sink === undefined ? { kind: "refused" } : { kind: "recorded", sink },
        )
      : Effect.succeed({ kind: "untracked" })
    return yield* Effect.acquireUseRelease(
      acquire,
      (ticket) => {
        if (ticket.kind === "refused") {
          return Effect.undefined
        }
        context.calls.push(log)
        const sink = ticket.kind === "recorded" ? ticket.sink : undefined
        return Effect.gen(function* () {
          const draft = context.draft && (yield* context.draft)
          if (context.stopped()) {
            yield* draft?.fail ?? Effect.void
            return undefined
          }
          // Rule 36: a failed, rejected, or interrupted attempt ends its draft failed, and a retry opens its own.
          return yield* attemptOnce(context, provider, request, log, attempt, draft, sink).pipe(
            Effect.onError(() => draft?.fail ?? Effect.void),
          )
        })
      },
      (ticket, exit) => {
        if (ticket.kind !== "recorded" || ticket.sink.settled()) {
          return Effect.void
        }
        return Exit.isSuccess(exit) && exit.value !== undefined
          ? ticket.sink.settle(log, exit.value)
          : interrupted(log, ticket.sink)
      },
    )
  })
  const policy = Schedule.exponential(500).pipe(
    Schedule.upTo({ times: context.retries }),
    Schedule.while(
      ({ input }) =>
        !context.stopped() &&
        (input instanceof ResponseRejected || (input instanceof ProviderFailure && input.retryable)),
    ),
    Schedule.modifyDelay(({ input, duration }) => {
      if (!(input instanceof ProviderFailure)) {
        return Effect.succeed(0)
      }
      const delay = input.retryAfter === undefined ? duration : Math.min(input.retryAfter, 60) * 1000
      // A graceful stop wakes the backoff, but lets a request already streaming reach its boundary.
      return Effect.as(Effect.timeoutOption(context.waitForStop, delay), 0)
    }),
  )
  return yield* requestOnce.pipe(
    Effect.retry(policy),
    Effect.catchIf(
      (error) => (error instanceof ResponseRejected || error instanceof ProviderFailure) && context.stopped(),
      () => Effect.undefined,
    ),
  )
})

/** @internal */
export type { ResponseRejected, StreamedCall, Finish }
