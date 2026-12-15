import type {
  ContentPart,
  LLMProviderInterface,
  ModelDefinition,
  ProviderMessage,
  ProviderRequest,
  ProviderTool,
  ProviderUsage,
} from "@standardagents/spec"
import { Cause, Context, Effect, Exit, Option, Predicate } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { redactMessages } from "#runtime/execution/assemble.ts"
import { callModel, ProviderFailure, providerToolResultsOf } from "#runtime/execution/call.ts"
import type { AttemptLog, CallContext, ModelCall, ModelResponse } from "#runtime/execution/call.ts"
import { observeSecrets } from "#runtime/execution/env.ts"
import { resolveProviderTools } from "#runtime/execution/provider-tools.ts"
import { isPlain, mapStrings, redactor } from "#runtime/execution/redact.ts"
import { projectMessages } from "#runtime/execution/request-provenance.ts"
import type { ExecutionOptions, SideScope, ThreadScope } from "#runtime/execution/step.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { Loaded, PromptSideValue } from "#runtime/execution/turn.ts"
import { routeFor } from "#runtime/providers/connection.ts"
import { Registry } from "#runtime/registry/service.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import type { CostSource, SettleModelCallAttempt, UpdateModelCallMetadata } from "#runtime/store/ModelCallStore.ts"
import { ThreadStore } from "#runtime/store/ThreadStore.ts"
import { describeCause } from "#runtime/untrusted.ts"

export interface ComputedCost {
  readonly costUsd: number | null
  readonly costSource: CostSource | null
}

export interface ModelPriceRates {
  readonly inputPrice?: number | undefined
  readonly outputPrice?: number | undefined
  readonly cachedPrice?: number | undefined
}

const rate = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined)
const NO_COST: ComputedCost = { costUsd: null, costSource: null }

interface Component {
  readonly tokens: number
  readonly provider: readonly unknown[]
  readonly model: readonly unknown[]
}

// Rule 12: a provider bill, then a metadata bill, then per-component unit rates. A used component without a rate
// leaves the call unpriced, never priced low.
export const computeModelCallCost = (
  usage: ProviderUsage,
  model: ModelPriceRates,
  metadata?: Readonly<Record<string, unknown>> | null,
): ComputedCost => {
  const billed = rate(usage.cost)
  if (billed !== undefined) {
    return { costUsd: billed, costSource: "provider_cost" }
  }
  const receipt = rate(metadata?.generation_cost) ?? rate(metadata?.total_cost)
  if (receipt !== undefined) {
    return { costUsd: receipt, costSource: "metadata" }
  }
  const prompt = Math.max(0, usage.promptTokens)
  const cached = Math.max(0, usage.cachedTokens ?? 0)
  const { pricing } = usage
  const components: readonly Component[] = [
    { tokens: Math.max(0, prompt - cached), provider: [pricing?.inputPerMillion], model: [model.inputPrice] },
    {
      tokens: Math.min(prompt, cached),
      provider: [pricing?.cachedInputPerMillion, pricing?.inputPerMillion],
      model: [model.cachedPrice, model.inputPrice],
    },
    { tokens: Math.max(0, usage.completionTokens), provider: [pricing?.outputPerMillion], model: [model.outputPrice] },
  ]
  let total = 0
  let fromProvider = false
  for (const { tokens, provider, model: fallback } of components) {
    if (tokens === 0) {
      continue
    }
    const reported = provider.map(rate).find(Predicate.isNotUndefined)
    const unit = reported ?? fallback.map(rate).find(Predicate.isNotUndefined)
    if (unit === undefined) {
      return NO_COST
    }
    fromProvider ||= reported !== undefined
    total += tokens * unit
  }
  return { costUsd: total / 1_000_000, costSource: fromProvider ? "provider_pricing" : "static_model" }
}

const IMAGE_TOKENS = 1024
const textTokens = (text: string) => Math.ceil(text.length / 4)
const jsonTokens = (value: unknown) => textTokens(JSON.stringify(value) ?? "")

const partTokens = (part: ContentPart) => {
  switch (part.type) {
    case "text": {
      return textTokens(part.text)
    }
    case "image":
    case "image_url": {
      return IMAGE_TOKENS
    }
    default: {
      const { data: _, ...rest } = part as ContentPart & { data?: unknown }
      return jsonTokens(rest)
    }
  }
}

const contentTokens = (content: unknown): number => {
  if (typeof content === "string") {
    return textTokens(content)
  }
  if (Array.isArray(content)) {
    let total = 0
    for (const part of content as ContentPart[]) {
      total += partTokens(part)
    }
    return total
  }
  return content === null || content === undefined ? 0 : jsonTokens(content)
}

const messageTokens = (message: ProviderMessage) => {
  if (message.role !== "assistant") {
    return contentTokens(message.content)
  }
  return (
    contentTokens(message.content) +
    contentTokens(message.reasoning) +
    (message.toolCalls === undefined ? 0 : jsonTokens(message.toolCalls)) +
    (message.reasoningDetails === undefined ? 0 : jsonTokens(message.reasoningDetails))
  )
}

// Rule 8: a deterministic lower bound over the messages, which hold the system text, and the tools, each once. A
// string costs a token per four UTF-16 units, an image a fixed 1024 whatever its payload.
export const estimateRequestTokens = (request: Pick<ProviderRequest, "messages" | "tools">): number => {
  let total = 0
  for (const message of request.messages) {
    total += messageTokens(message)
  }
  for (const tool of request.tools ?? []) {
    total += jsonTokens(tool)
  }
  return total
}

type Model = Loaded<ModelDefinition>

const assignOwn = (target: Record<string, unknown>, source: Readonly<Record<string, unknown>>) => {
  for (const key of Object.keys(source)) {
    const value = source[key]
    if (value !== undefined) {
      Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true })
    }
  }
}

const isRecordObject = (value: unknown): value is Record<string, unknown> =>
  Predicate.isObject(value) && !Array.isArray(value)

const explicitOnly = (options: unknown) =>
  isRecordObject(options) &&
  Object.hasOwn(options, "provider") &&
  isRecordObject(options.provider) &&
  Object.hasOwn(options.provider, "only") &&
  options.provider.only !== undefined
    ? options.provider.only
    : undefined

// Rule 9: model, then prompt, then the request's own options, without touching a definition. includedProviders fills
// provider.only unless the prompt or request tier set it; higher provider fields keep the highest explicit only.
const mergeProviderOptions = (
  model: Model,
  prompt: PromptSideValue["prompt"]["value"],
  call: ExecutionOptions["providerOptions"],
) => {
  const included = model.value.includedProviders ?? []
  if (
    model.value.providerOptions === undefined &&
    prompt.providerOptions === undefined &&
    call === undefined &&
    included.length === 0
  ) {
    return undefined
  }
  const merged: Record<string, unknown> = {}
  for (const tier of [model.value.providerOptions, prompt.providerOptions, call]) {
    if (tier !== undefined) {
      assignOwn(merged, tier)
    }
  }
  const chosenOnly =
    explicitOnly(call) ??
    explicitOnly(prompt.providerOptions) ??
    (included.length > 0 ? [...included] : explicitOnly(model.value.providerOptions))
  if (chosenOnly !== undefined) {
    const current = Object.hasOwn(merged, "provider") && isRecordObject(merged.provider) ? merged.provider : {}
    const provider: Record<string, unknown> = {}
    assignOwn(provider, current as Readonly<Record<string, unknown>>)
    Object.defineProperty(provider, "only", {
      value: Array.isArray(chosenOnly) ? [...chosenOnly] : chosenOnly,
      enumerable: true,
      writable: true,
      configurable: true,
    })
    Object.defineProperty(merged, "provider", {
      value: provider,
      enumerable: true,
      writable: true,
      configurable: true,
    })
  }
  return merged
}

const withLevels = (reasoning: NonNullable<ProviderRequest["reasoning"]>, model: Model) => {
  const { levels: _, ...rest } = reasoning
  const levels = model.value.capabilities?.reasoningLevels
  return reasoning.level === undefined || levels === undefined ? rest : { ...rest, levels }
}

const refuse = (message: string) => Effect.fail(new SetupError({ message }))

const toolsOf = (model: Model) => {
  const caps = model.value.capabilities
  return (caps?.supportsToolCalls ?? caps?.functionCalling) !== false
}

export const staticCapabilityProblem = (
  turn: PromptSideValue,
  model: Model,
  responseFormat: ProviderRequest["responseFormat"] | undefined,
) => {
  const caps = model.value.capabilities
  if (turn.prompt.value.toolChoice === "required" && !toolsOf(model)) {
    return `Model ${model.qualifiedName} cannot call tools, and prompt ${turn.prompt.qualifiedName} requires one`
  }
  if (responseFormat?.type === "json" && (caps?.supportsJsonMode ?? caps?.structuredOutputs) !== true) {
    return `Model ${model.qualifiedName} does not support JSON mode`
  }
  return undefined
}

// Rule 8: the refusals a candidate's capabilities make before anything is sent.
const capabilityProblem = (
  turn: PromptSideValue,
  model: Model,
  tools: readonly ProviderTool[],
  responseFormat: ProviderRequest["responseFormat"],
) => {
  const staticProblem = staticCapabilityProblem(turn, model, responseFormat)
  if (staticProblem !== undefined) {
    return staticProblem
  }
  if (turn.prompt.value.toolChoice === "required" && tools.length === 0) {
    return `Prompt ${turn.prompt.qualifiedName} sets toolChoice to required but its request offers no tools`
  }
  return undefined
}

const overflow = (request: ProviderRequest, model: Model) => {
  const limit = model.value.capabilities?.maxContextTokens
  if (limit === undefined) {
    return undefined
  }
  const estimate = estimateRequestTokens(request)
  return estimate > limit
    ? new ProviderFailure({
        message: `The request needs at least ${estimate} tokens, over the ${limit} of model ${model.qualifiedName}`,
        code: "invalid_request",
        origin: "runtime",
      })
    : undefined
}

const OUTPUT_OPTION_KEYS = ["max_tokens", "max_output_tokens", "max_completion_tokens", "maxOutputTokens"] as const
const positiveLimit = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined

// Rule 8: enforce the model output ceiling without raising any lower configured provider limit.
const applyOutputCeiling = (
  requested: number | undefined,
  providerOptions: Record<string, unknown> | undefined,
  model: Model,
): { readonly maxOutputTokens: number | undefined; readonly providerOptions: Record<string, unknown> | undefined } => {
  const ceiling = positiveLimit(model.value.capabilities?.maxOutputTokens)
  if (ceiling === undefined) {
    return { maxOutputTokens: requested, providerOptions }
  }
  const current = positiveLimit(requested)
  const optionOf = (key: string) =>
    providerOptions === undefined
      ? undefined
      : positiveLimit(Object.hasOwn(providerOptions, key) ? providerOptions[key] : undefined)
  let effective = current === undefined ? ceiling : Math.min(current, ceiling)
  for (const key of OUTPUT_OPTION_KEYS) {
    effective = Math.min(effective, optionOf(key) ?? effective)
  }
  // Every output key the request carries agrees with the one effective limit, so no key asks for more.
  let clamped = providerOptions
  for (const key of OUTPUT_OPTION_KEYS) {
    const option = optionOf(key)
    if (option === undefined || option <= effective || providerOptions === undefined) {
      continue
    }
    if (clamped === providerOptions) {
      clamped = {}
      assignOwn(clamped, providerOptions)
    }
    Object.defineProperty(clamped, key, { value: effective, enumerable: true, writable: true, configurable: true })
  }
  return { maxOutputTokens: effective, providerOptions: clamped }
}

// Rule 8: the candidate's capabilities shape its request, or refuse it before anything is sent.
const projectRequest = (
  turn: PromptSideValue,
  options: ExecutionOptions,
  canonical: ProviderRequest,
  model: Model,
  providerTools: readonly ProviderTool[],
) => {
  const prompt = turn.prompt.value
  const toolsOk = toolsOf(model)
  const { tools: local, toolChoice: _, parallelToolCalls: __, providerOptions: ___, reasoning, ...rest } = canonical
  const tools = toolsOk ? [...(local ?? []), ...providerTools] : []
  const responseFormat = options.responseFormat ?? canonical.responseFormat
  const problem = capabilityProblem(turn, model, tools, responseFormat)
  if (problem !== undefined) {
    return refuse(problem)
  }
  const mergedOptions = mergeProviderOptions(model, prompt, options.providerOptions)
  const { maxOutputTokens: output, providerOptions } = applyOutputCeiling(
    canonical.maxOutputTokens,
    mergedOptions,
    model,
  )
  const request: ProviderRequest = {
    ...rest,
    model: model.value.model,
    messages: projectMessages(canonical.messages, model),
    ...(tools.length === 0 ? {} : { tools }),
    ...(tools.length === 0 || prompt.toolChoice === undefined ? {} : { toolChoice: prompt.toolChoice }),
    ...(toolsOk && prompt.parallelToolCalls !== undefined ? { parallelToolCalls: prompt.parallelToolCalls } : {}),
    ...(reasoning === undefined ? {} : { reasoning: withLevels(reasoning, model) }),
    ...(providerOptions === undefined ? {} : { providerOptions }),
    ...(responseFormat === undefined ? {} : { responseFormat }),
    ...(output === undefined ? {} : { maxOutputTokens: output }),
  }
  return Effect.succeed(request)
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null)

const statusOf = (log: ModelCall) => {
  if (log.rejected !== undefined) {
    return "rejected"
  }
  return log.error === undefined ? "succeeded" : "error"
}

const settlement = (log: ModelCall, response: ModelResponse | undefined, model: Model): SettleModelCallAttempt => {
  const { usage } = log
  const cost = usage === undefined ? NO_COST : computeModelCallCost(usage, model.value)
  return {
    status: statusOf(log),
    finishReason: log.finishReason ?? null,
    promptTokens: count(usage?.promptTokens),
    completionTokens: count(usage?.completionTokens),
    totalTokens: count(usage?.totalTokens),
    reasoningTokens: count(usage?.reasoningTokens),
    cachedTokens: count(usage?.cachedTokens),
    ...cost,
    pricing: usage?.pricing ?? null,
    providerToolsCount: response?.providerTools ?? log.providerTools ?? 0,
    providerTools: response?.providerToolResults ?? providerToolResultsOf(log) ?? null,
    imagesCount: log.images ?? 0,
    error: log.error ?? null,
    rejected: log.rejected ?? null,
  }
}

const metadataUpdate = (log: ModelCall, model: Model): UpdateModelCallMetadata => {
  const metadata = log.metadata ?? null
  const cost = log.usage && metadata ? computeModelCallCost(log.usage, model.value, metadata) : NO_COST
  return {
    metadata,
    metadataError: log.metadataError ?? null,
    ...(cost.costSource === "metadata" && { costUsd: cost.costUsd, costSource: "metadata" as const }),
  }
}

// A log write that fails is reported, and the model call it describes goes on.
const reported = (label: string) => (effect: Effect.Effect<boolean, SqlError>) =>
  effect.pipe(
    Effect.asVoid,
    Effect.catch((error) => Effect.logWarning(`Recording a model call ${label} failed: ${describeCause(error)}`)),
  )

// Rule 11: a running row before the request, settled once, with metadata written whenever it arrives.
const durableAttempts = (thread: ThreadScope, model: Model, candidateIndex: number): AttemptLog => {
  const store = Context.get(thread.services, ModelCallStore)
  const threadId = thread.thread.id
  const secrets = thread.secrets.values
  return {
    begin: (log, provider) =>
      Effect.gen(function* () {
        const id = crypto.randomUUID()
        const inserted = yield* store.recordAttempt({
          id,
          threadId,
          flowId: thread.run.flowId,
          step: log.step,
          attempt: log.attempt,
          candidateIndex,
          modelDefinition: model.qualifiedName,
          providerName: provider.name,
          modelId: log.model,
          secrets,
        })
        if (!inserted) {
          return undefined
        }
        let settled = false
        let settledResponse: ModelResponse | undefined
        return {
          settled: () => settled,
          settle: (attempt, response) =>
            Effect.suspend(() => {
              if (settled) {
                return Effect.void
              }
              if (response !== undefined) {
                settledResponse = response
              }
              const update = { ...settlement(attempt, response ?? settledResponse, model), threadId, secrets }
              return reported("settlement")(
                store.settleAttempt(id, update).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      settled = true
                    }),
                  ),
                ),
              )
            }),
          metadata: (attempt) =>
            reported("metadata")(store.updateMetadata(id, { ...metadataUpdate(attempt, model), threadId, secrets })),
        }
      }),
  }
}

export type CandidateContext<R> = Omit<CallContext<R>, "provider" | "streaming" | "attempts" | "toolChoice">

// Persists secrets added to thread.secrets during setup even if a soft failure or interrupt unwinds the region.
export const persistDiscoveredSecrets = <A, E, R>(
  thread: ThreadScope,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> =>
  Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const before = new Set(thread.secrets.values)
      const unobserve = observeSecrets(thread.secrets.values, (value) => {
        if (!before.has(value)) {
          thread.run.pendingClassifications.add(value)
        }
      })
      const exit = yield* Effect.exit(restore(effect))
      unobserve()
      for (const value of thread.secrets.values) {
        if (!before.has(value)) {
          thread.run.pendingClassifications.add(value)
        }
      }
      if (thread.run.pendingClassifications.size > 0) {
        const batch = new Set(thread.run.pendingClassifications)
        const classifyExit = yield* Effect.exit(
          Context.get(thread.services, ThreadStore).classify(thread.thread.id, batch),
        )
        if (Exit.isSuccess(classifyExit)) {
          for (const value of batch) {
            thread.run.pendingClassifications.delete(value)
          }
        } else {
          if (Exit.isSuccess(exit)) {
            return yield* Effect.failCause(classifyExit.cause)
          }
          const error = Option.getOrUndefined(Cause.findErrorOption(classifyExit.cause))
          if (error !== undefined && !Cause.hasInterrupts(exit.cause)) {
            return yield* error
          }
          yield* Effect.logWarning(`Persisting newly classified secrets failed: ${describeCause(classifyExit.cause)}`)
        }
      }
      return Exit.isSuccess(exit) ? exit.value : yield* Effect.failCause(exit.cause)
    }),
  )

// One candidate's provider, provider tools, and request. Any refusal here moves on to the next candidate.
const prepareCandidate = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  canonical: ProviderRequest,
  turn: PromptSideValue,
) {
  const precheck = staticCapabilityProblem(turn, turn.model, options.responseFormat ?? canonical.responseFormat)
  if (precheck !== undefined) {
    return yield* refuse(precheck)
  }
  const { provider, tools } = yield* persistDiscoveredSecrets(
    thread,
    Effect.gen(function* () {
      const build = yield* side.providerOf(turn.model)
      // The instance that listed the provider tools also sends the first request. Retries build fresh ones.
      let discovered: LLMProviderInterface | undefined
      const tools = yield* resolveProviderTools(
        turn,
        Effect.tap(build, (instance) => Effect.sync(() => (discovered = instance))),
        thread.secrets,
      )
      const provider = Effect.suspend(() => {
        const first = discovered
        discovered = undefined
        return first === undefined ? build : Effect.succeed(first)
      })
      return { provider, tools }
    }),
  )
  const request = yield* projectRequest(turn, options, canonical, turn.model, tools)
  if (thread.secrets.values.size > 0) {
    const redact = redactor(thread.secrets.values)
    request.messages = redactMessages(request.messages, redact)
    if (request.providerOptions !== undefined) {
      request.providerOptions = mapStrings(request.providerOptions, redact, redact)
    }
    if (request.responseFormat?.type === "json" && request.responseFormat.schema !== undefined) {
      request.responseFormat = {
        type: "json",
        schema: mapStrings(request.responseFormat.schema, redact, redact),
      }
    }
  }
  const failure = overflow(request, turn.model)
  if (failure !== undefined) {
    return yield* failure
  }
  return { provider, request }
})

const clonePlain = <A extends object>(value: A, seen: WeakMap<object, unknown>): A => {
  const copy: Record<string, unknown> = Object.getPrototypeOf(value) === null ? Object.create(null) : {}
  seen.set(value, copy)
  for (const key of Object.keys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key)
    if (desc !== undefined) {
      Object.defineProperty(copy, key, {
        value: safeClone(desc.value, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      })
    }
  }
  return copy as A
}

const mapSize = Object.getOwnPropertyDescriptor(Map.prototype, "size")?.get
const setSize = Object.getOwnPropertyDescriptor(Set.prototype, "size")?.get
const mapEntries = Map.prototype.entries
const setValues = Set.prototype.values

const isMapLike = (value: object): value is Map<unknown, unknown> => {
  if (value instanceof Map) {
    return true
  }
  if (mapSize === undefined) {
    return false
  }
  try {
    Reflect.apply(mapSize, value, [])
    return true
  } catch {
    return false
  }
}

const isSetLike = (value: object): value is Set<unknown> => {
  if (value instanceof Set) {
    return true
  }
  if (setSize === undefined) {
    return false
  }
  try {
    Reflect.apply(setSize, value, [])
    return true
  } catch {
    return false
  }
}

const cloneCollection = <A extends object>(value: A, seen: WeakMap<object, unknown>): A | undefined => {
  if (isMapLike(value)) {
    const copy = new Map<unknown, unknown>()
    seen.set(value, copy)
    for (const [key, entry] of Reflect.apply(mapEntries, value, [])) {
      copy.set(safeClone(key, seen), safeClone(entry, seen))
    }
    return copy as A
  }
  if (isSetLike(value)) {
    const copy = new Set<unknown>()
    seen.set(value, copy)
    for (const entry of Reflect.apply(setValues, value, [])) {
      copy.add(safeClone(entry, seen))
    }
    return copy as A
  }
  return undefined
}

const safeClone = <A>(value: A, seen = new WeakMap<object, unknown>()): A => {
  if (typeof value !== "object" || value === null) {
    return value
  }
  if (seen.has(value)) {
    return seen.get(value) as A
  }
  if (Array.isArray(value)) {
    const copy: unknown[] = []
    seen.set(value, copy)
    for (const [index, item] of value.entries()) {
      copy[index] = safeClone(item, seen)
    }
    return copy as A
  }
  const collection = cloneCollection(value, seen)
  if (collection !== undefined) {
    return collection
  }
  if (isPlain(value)) {
    return clonePlain(value, seen)
  }
  try {
    const cloned = structuredClone(value)
    seen.set(value, cloned)
    return cloned
  } catch {
    return value
  }
}

const candidateTurn = (turn: PromptSideValue, model: Model): PromptSideValue =>
  model === turn.model ? turn : { ...turn, model }

type CandidateFailure =
  | SetupError
  | ProviderFailure
  | Extract<Effect.Error<ReturnType<typeof callModel>>, { readonly _tag: "ResponseRejected" }>

// Rule 7: the candidates in order, each with its own retry budget. A stop ends the chain at once. The last failure is
// the step's when every candidate fails.
export const callCandidates = Effect.fnUntraced(function* <R>(
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  canonical: ProviderRequest,
  context: CandidateContext<R>,
) {
  let failure: CandidateFailure = new SetupError({
    message: `Prompt ${side.turn.prompt.qualifiedName} has no model to call`,
  })
  for (const [index, model] of side.candidates.entries()) {
    if (context.stopped()) {
      return undefined
    }
    if (index > 0) {
      yield* context.record(`fallback to ${model.qualifiedName} after ${failure.message}`)
    }
    const turn = candidateTurn(side.turn, model)
    const attempt = Effect.gen(function* () {
      const { provider, request } = yield* prepareCandidate(side, thread, options, canonical, turn)
      if (context.stopped()) {
        return undefined
      }
      yield* thread.observe({
        type: "request",
        request: {
          ...request,
          messages: structuredClone(request.messages),
          ...(request.tools !== undefined && { tools: safeClone(request.tools) }),
          ...(request.toolChoice !== undefined && { toolChoice: safeClone(request.toolChoice) }),
          ...(request.reasoning !== undefined && { reasoning: safeClone(request.reasoning) }),
          ...(request.providerOptions !== undefined && { providerOptions: safeClone(request.providerOptions) }),
          ...(request.responseFormat !== undefined && { responseFormat: safeClone(request.responseFormat) }),
        },
      })
      const route =
        options.provider === undefined
          ? routeFor(
              Context.get(thread.services, Registry).configuration.routes,
              model.value.provider,
              model.value.model,
            )
          : undefined
      return yield* callModel(
        {
          ...context,
          record: route
            ? (detail) =>
                context.record(`${detail} via ${route.via}${route.remoteModel ? ` (${route.remoteModel})` : ""}`)
            : context.record,
          provider,
          streaming: model.value.capabilities?.supportsStreaming !== false,
          attempts: durableAttempts(thread, model, index),
          toolChoice: turn.prompt.value.toolChoice,
        },
        request,
      )
    })
    const result = yield* Effect.result(attempt)
    if (result._tag === "Success") {
      return result.success && { response: result.success, turn }
    }
    const err = result.failure
    if (err._tag !== "SetupError" && err._tag !== "ProviderFailure" && err._tag !== "ResponseRejected") {
      return yield* err
    }
    if (context.stopped()) {
      return undefined
    }
    failure = err
  }
  return yield* failure
})
