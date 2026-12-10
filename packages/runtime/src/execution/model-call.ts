import type {
  ContentPart,
  ModelDefinition,
  ProviderMessage,
  ProviderRequest,
  ProviderTool,
  ProviderUsage,
} from "@standardagents/spec"
import { Context, Effect, Predicate } from "effect"
import type { SqlError } from "effect/sql/SqlError"
import { redactMessages } from "#runtime/execution/assemble.ts"
import { callModel, ProviderFailure } from "#runtime/execution/call.ts"
import type { AttemptLog, CallContext, ModelCall, ModelResponse } from "#runtime/execution/call.ts"
import { resolveProviderTools } from "#runtime/execution/provider-tools.ts"
import { redactor } from "#runtime/execution/redact.ts"
import { projectMessages } from "#runtime/execution/request-provenance.ts"
import type { ExecutionOptions, SideScope, ThreadScope } from "#runtime/execution/step.ts"
import { SetupError } from "#runtime/execution/turn.ts"
import type { Loaded, PromptSideValue } from "#runtime/execution/turn.ts"
import { ModelCallStore } from "#runtime/store/ModelCallStore.ts"
import type { CostSource, SettleModelCallAttempt, UpdateModelCallMetadata } from "#runtime/store/ModelCallStore.ts"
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

const setsOnly = (options: unknown) =>
  Predicate.isObject(options) && Predicate.isObject(options.provider) && options.provider.only !== undefined

// Rule 9: model, then prompt, then the request's own options, without touching a definition. includedProviders fills
// provider.only unless a higher tier set it.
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
  const merged: Record<string, unknown> = { ...model.value.providerOptions, ...prompt.providerOptions, ...call }
  if (included.length > 0 && !setsOnly(prompt.providerOptions) && !setsOnly(call)) {
    const existing = Predicate.isObject(merged.provider) ? merged.provider : {}
    merged.provider = { ...existing, only: [...included] }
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

// Rule 8: the refusals a candidate's capabilities make before anything is sent.
const capabilityProblem = (
  turn: PromptSideValue,
  model: Model,
  tools: readonly ProviderTool[],
  responseFormat: ProviderRequest["responseFormat"],
) => {
  const caps = model.value.capabilities
  const { toolChoice } = turn.prompt.value
  if (toolChoice === "required" && !toolsOf(model)) {
    return `Model ${model.qualifiedName} cannot call tools, and prompt ${turn.prompt.qualifiedName} requires one`
  }
  if (toolChoice === "required" && tools.length === 0) {
    return `Prompt ${turn.prompt.qualifiedName} sets toolChoice to required but its request offers no tools`
  }
  if (responseFormat?.type === "json" && (caps?.supportsJsonMode ?? caps?.structuredOutputs) !== true) {
    return `Model ${model.qualifiedName} does not support JSON mode`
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

const outputLimit = (requested: number | undefined, model: Model) => {
  const ceiling = model.value.capabilities?.maxOutputTokens
  return ceiling === undefined ? requested : Math.min(requested ?? ceiling, ceiling)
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
  const output = outputLimit(canonical.maxOutputTokens, model)
  const providerOptions = mergeProviderOptions(model, prompt, options.providerOptions)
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
  const failure = overflow(request, model)
  return failure === undefined ? Effect.succeed(request) : Effect.fail(failure)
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
    providerTools: response?.providerToolResults ?? null,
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
        const entry = { id, threadId, flowId: thread.run.flowId, step: log.step, attempt: log.attempt, secrets }
        yield* reported("attempt")(
          store.recordAttempt({
            ...entry,
            candidateIndex,
            modelDefinition: model.qualifiedName,
            providerName: provider.name,
            modelId: log.model,
          }),
        )
        let settled = false
        return {
          settle: (attempt, response) =>
            Effect.suspend(() => {
              if (settled) {
                return Effect.void
              }
              settled = true
              const update = { ...settlement(attempt, response, model), threadId, secrets }
              return reported("settlement")(store.settleAttempt(id, update))
            }),
          metadata: (attempt) =>
            reported("metadata")(store.updateMetadata(id, { ...metadataUpdate(attempt, model), threadId, secrets })),
        }
      }),
  }
}

export type CandidateContext<R> = Omit<CallContext<R>, "provider" | "streaming" | "attempts" | "toolChoice">

// One candidate's provider, provider tools, and request. Any refusal here moves on to the next candidate.
const prepareCandidate = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  canonical: ProviderRequest,
  turn: PromptSideValue,
) {
  const provider = yield* side.providerOf(turn.model)
  const known = thread.secrets.values.size
  const tools = yield* resolveProviderTools(turn, provider, thread.secrets)
  const request = yield* projectRequest(turn, options, canonical, turn.model, tools)
  // A provider tool's variables can add secret values after assembly redacted the messages.
  if (thread.secrets.values.size > known) {
    request.messages = redactMessages(request.messages, redactor(thread.secrets.values))
  }
  return { provider, request }
})

const candidateTurn = (turn: PromptSideValue, model: Model): PromptSideValue =>
  model === turn.model ? turn : { ...turn, model }

// Rule 7: the candidates in order, each with its own retry budget. A stop ends the chain at once. The last failure is
// the step's when every candidate fails.
export const callCandidates = Effect.fnUntraced(function* <R>(
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  canonical: ProviderRequest,
  context: CandidateContext<R>,
) {
  let failure: Effect.Error<ReturnType<typeof prepareCandidate>> | Effect.Error<ReturnType<typeof callModel>> =
    new SetupError({ message: `Prompt ${side.turn.prompt.qualifiedName} has no model to call` })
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
      return yield* callModel(
        {
          ...context,
          provider,
          streaming: model.value.capabilities?.supportsStreaming !== false,
          attempts: durableAttempts(thread, model, index),
          toolChoice: request.tools === undefined ? undefined : turn.prompt.value.toolChoice,
        },
        request,
      )
    })
    const result = yield* Effect.result(attempt)
    if (result._tag === "Success") {
      return result.success && { response: result.success, turn }
    }
    if (context.stopped()) {
      return undefined
    }
    failure = result.failure
  }
  return yield* failure
})
