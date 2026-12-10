import { mapReasoningLevel, ProviderError } from "@standardagents/spec"
import type {
  ContentPart,
  ErrorOrigin,
  LLMProviderInterface,
  ProviderAssistantMessage,
  ProviderConfigSlots,
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ProviderFinishReason,
  ProviderMessage,
  ProviderModelInfo,
  ProviderReasoningDetail,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderToolCallPart,
  ProviderToolResultContent,
  ProviderUsage,
} from "@standardagents/spec"
import { Function, Predicate } from "effect"
import {
  bodyOf,
  dataUrl,
  endpointOf,
  filterModels,
  getJson,
  guardedStream,
  inspection,
  jsonDataEvents,
  listOf,
  modelsPage,
  optional,
  postJson,
  readJson,
  svgToDataUri,
} from "#runtime/providers/http.ts"
import type { Json } from "#runtime/providers/http.ts"

export { parsedDataUrl } from "#runtime/providers/http.ts"

const NAME = "openai_compatible"
const ORIGIN = `provider:${NAME}` as const

const dataUri = (mediaType: string, data: string) =>
  dataUrl(data) === undefined ? `data:${mediaType};base64,${data}` : data

const nativeContent = (content: string | readonly ContentPart[]) =>
  typeof content === "string"
    ? content
    : content.map((part) => {
        if (part.type === "text") {
          return { type: "text", text: part.text }
        }
        if (part.type === "image") {
          return { type: "image_url", image_url: { url: dataUri(part.mediaType, part.data), detail: part.detail } }
        }
        if (part.type === "image_url") {
          return { type: "image_url", image_url: part.image_url }
        }
        return { type: "file", file: { filename: part.filename, file_data: dataUri(part.mediaType, part.data) } }
      })

const toolResultText = (content: ProviderToolResultContent): string => {
  if (typeof content === "string") {
    return content
  }
  if (Array.isArray(content)) {
    return content.map((part) => (part.type === "text" ? part.text : `[${part.type} content]`)).join("\n")
  }
  return content.type === "text" ? content.text : content.error
}

// Chat completions endpoints that return structured reasoning use the reasoning_details shape of OpenRouter, with
// types reasoning.text, reasoning.summary, and reasoning.encrypted. A detail in the package's shape is read too.
const TYPES: Readonly<Record<string, ProviderReasoningDetail["type"]>> = {
  "reasoning.text": "text",
  "reasoning.summary": "summary",
  "reasoning.encrypted": "encrypted",
  text: "text",
  summary: "summary",
  encrypted: "encrypted",
}

const detailOf = (value: unknown): ProviderReasoningDetail | undefined => {
  const type = Predicate.isObject(value) && typeof value.type === "string" ? TYPES[value.type] : undefined
  if (!Predicate.isObject(value) || type === undefined) {
    return undefined
  }
  return {
    type,
    ...optional("id", value.id),
    ...optional("text", value.text ?? value.summary),
    ...optional("data", value.data ?? value.signature),
    ...optional("format", value.format),
  }
}

// The wire field that holds a detail's text and the one that holds its data, which detailOf reads back.
const NATIVE_FIELDS: Readonly<
  Record<ProviderReasoningDetail["type"], { readonly text: string; readonly data: string }>
> = {
  text: { text: "text", data: "signature" },
  summary: { text: "summary", data: "signature" },
  encrypted: { text: "text", data: "data" },
}

const nativeDetail = (detail: ProviderReasoningDetail): Json => ({
  type: `reasoning.${detail.type}`,
  ...optional("id", detail.id),
  ...optional("format", detail.format),
  ...optional(NATIVE_FIELDS[detail.type].text, detail.text),
  ...optional(NATIVE_FIELDS[detail.type].data, detail.data),
})

// Messages section 1.3: earlier reasoning goes back in the fields it arrived in. The runtime passes only the
// details that the selected model accepts.
const nativeReasoning = (message: ProviderAssistantMessage): Json => ({
  ...optional("reasoning_content", message.reasoning),
  ...(message.reasoningDetails === undefined || message.reasoningDetails.length === 0
    ? {}
    : { reasoning_details: message.reasoningDetails.map(nativeDetail) }),
})

const nativeMessage = (message: ProviderMessage): Json => {
  switch (message.role) {
    case "system": {
      return { role: "system", content: message.content }
    }
    case "user": {
      return { role: "user", content: nativeContent(message.content) }
    }
    case "assistant": {
      const calls = message.toolCalls ?? []
      return calls.length === 0
        ? { role: "assistant", content: message.content ?? "", ...nativeReasoning(message) }
        : {
            role: "assistant",
            content: message.content ?? null,
            ...nativeReasoning(message),
            tool_calls: calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: JSON.stringify(call.arguments) },
              ...(call.extraContent === undefined ? {} : { extra_content: call.extraContent }),
            })),
          }
    }
    case "tool": {
      return { role: "tool", tool_call_id: message.toolCallId, content: toolResultText(message.content) }
    }
    default: {
      return Function.absurd(message)
    }
  }
}

export const reasoningEffort = (request: ProviderRequest): { readonly set: boolean; readonly value?: string } => {
  const level = request.reasoning?.level
  if (level === undefined) {
    return { set: false }
  }
  const levels = request.reasoning?.levels
  if (levels === undefined || Object.keys(levels).length === 0) {
    return { set: false }
  }
  const mapped = mapReasoningLevel(level, levels)
  return mapped === null ? { set: true } : { set: true, value: mapped }
}

export const requestBody = (request: ProviderRequest, stream: boolean): Json => {
  const tools = request.tools ?? []
  const body: Json = { ...request.providerOptions, model: request.model, messages: request.messages.map(nativeMessage) }
  if (tools.length > 0) {
    body.tools = tools.map((tool) => ({ type: "function", function: tool.function }))
    if (request.toolChoice !== undefined) {
      body.tool_choice =
        typeof request.toolChoice === "string"
          ? request.toolChoice
          : { type: "function", function: { name: request.toolChoice.name } }
    }
    if (request.parallelToolCalls !== undefined) {
      body.parallel_tool_calls = request.parallelToolCalls
    }
  }
  if (request.user !== undefined) {
    body.user = request.user
  }
  if (request.maxOutputTokens !== undefined) {
    body.max_tokens = request.maxOutputTokens
  }
  if (request.temperature !== undefined) {
    body.temperature = request.temperature
  }
  if (request.topP !== undefined) {
    body.top_p = request.topP
  }
  if (request.stopSequences !== undefined) {
    body.stop = request.stopSequences
  }
  if (request.responseFormat?.type === "json") {
    body.response_format =
      request.responseFormat.schema === undefined
        ? { type: "json_object" }
        : { type: "json_schema", json_schema: { name: "response", schema: request.responseFormat.schema } }
  }
  const effort = reasoningEffort(request)
  if (effort.set) {
    delete body.reasoning_effort
    if (effort.value !== undefined) {
      body.reasoning_effort = effort.value
    }
  }
  if (stream) {
    body.stream = true
    body.stream_options = {
      ...(Predicate.isObject(body.stream_options) ? body.stream_options : {}),
      include_usage: true,
    }
  }
  return body
}

const finishReason = (value: unknown): ProviderFinishReason => {
  switch (value) {
    case "length": {
      return "length"
    }
    case "tool_calls":
    case "function_call": {
      return "tool_calls"
    }
    case "content_filter": {
      return "content_filter"
    }
    case "error": {
      return "error"
    }
    default: {
      return "stop"
    }
  }
}

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0)

export const usageOf = (value: unknown): ProviderUsage => {
  const usage = Predicate.isObject(value) ? value : {}
  const result: ProviderUsage = {
    promptTokens: count(usage.prompt_tokens),
    completionTokens: count(usage.completion_tokens),
    totalTokens: count(usage.total_tokens),
  }
  const completion = Predicate.isObject(usage.completion_tokens_details) ? usage.completion_tokens_details : {}
  const prompt = Predicate.isObject(usage.prompt_tokens_details) ? usage.prompt_tokens_details : {}
  if (typeof completion.reasoning_tokens === "number") {
    result.reasoningTokens = completion.reasoning_tokens
  }
  if (typeof prompt.cached_tokens === "number") {
    result.cachedTokens = prompt.cached_tokens
  }
  if (typeof usage.cost === "number") {
    result.cost = usage.cost
  }
  return result
}

const parseArguments = (text: string): Json | undefined => {
  try {
    const parsed: unknown = JSON.parse(text === "" ? "{}" : text)
    return Predicate.isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

// A streamed detail arrives in fragments that share an index, so the fragments of one detail are joined.
const addDetails = (
  details: ProviderReasoningDetail[],
  indexed: Map<number, ProviderReasoningDetail>,
  value: unknown,
) => {
  for (const part of Array.isArray(value) ? value : []) {
    const detail = detailOf(part)
    if (detail === undefined) {
      continue
    }
    const index = Predicate.isObject(part) && typeof part.index === "number" ? part.index : undefined
    const earlier = index === undefined ? undefined : indexed.get(index)
    if (earlier === undefined) {
      details.push(detail)
      if (index !== undefined) {
        indexed.set(index, detail)
      }
      continue
    }
    if (detail.text !== undefined) {
      earlier.text = (earlier.text ?? "") + detail.text
    }
    if (detail.data !== undefined) {
      earlier.data = (earlier.data ?? "") + detail.data
    }
    if (earlier.id === undefined && detail.id !== undefined) {
      earlier.id = detail.id
    }
    if (earlier.format === undefined && detail.format !== undefined) {
      earlier.format = detail.format
    }
  }
}

const reasoningText = (delta: Json): string | undefined => {
  if (typeof delta.reasoning_content === "string") {
    return delta.reasoning_content
  }
  if (typeof delta.reasoning === "string") {
    return delta.reasoning
  }
  return undefined
}

interface WireCall {
  id: string
  name: string
  arguments: string
  extraContent?: Json
}

type ParsedEvent =
  | { readonly kind: "error"; readonly chunk: ProviderStreamChunk }
  | { readonly kind: "ignore" }
  | { readonly kind: "event"; readonly event: Json }

const parseEvent = (data: string): ParsedEvent => {
  let event: unknown
  try {
    event = JSON.parse(data)
  } catch {
    return {
      kind: "error",
      chunk: { type: "error", error: `The endpoint sent an event that is not JSON: ${data.slice(0, 200)}` },
    }
  }
  if (!Predicate.isObject(event)) {
    return { kind: "ignore" }
  }
  if (Predicate.isObject(event.error)) {
    return {
      kind: "error",
      chunk: {
        type: "error",
        error: typeof event.error.message === "string" ? event.error.message : JSON.stringify(event.error),
        ...(typeof event.error.code === "string" ? { code: event.error.code } : {}),
      },
    }
  }
  return { kind: "event", event }
}

const firstChoice = (event: Json): Json | undefined =>
  Array.isArray(event.choices) && Predicate.isObject(event.choices[0]) ? event.choices[0] : undefined

const collectToolCallDeltas = (calls: Map<number, WireCall>, toolCalls: unknown): ProviderStreamChunk[] => {
  if (!Array.isArray(toolCalls)) {
    return []
  }
  const chunks: ProviderStreamChunk[] = []
  for (const part of toolCalls) {
    if (!Predicate.isObject(part)) {
      continue
    }
    const index = typeof part.index === "number" ? part.index : calls.size
    const fn = Predicate.isObject(part.function) ? part.function : {}
    let call = calls.get(index)
    if (call === undefined) {
      call = { id: typeof part.id === "string" ? part.id : `call_${index}`, name: "", arguments: "" }
      calls.set(index, call)
    }
    if (Predicate.isObject(part.extra_content)) {
      call.extraContent = part.extra_content
    }
    if (call.name === "" && typeof fn.name === "string" && fn.name !== "") {
      call.name = fn.name
      chunks.push({ type: "tool-call-start", id: call.id, name: call.name })
    }
    if (typeof fn.arguments === "string" && fn.arguments !== "") {
      call.arguments += fn.arguments
      chunks.push({ type: "tool-call-delta", id: call.id, argumentsDelta: fn.arguments })
    }
  }
  return chunks
}

const finalizeToolCalls = (calls: ReadonlyMap<number, WireCall>): ProviderStreamChunk[] => {
  const chunks: ProviderStreamChunk[] = []
  for (const call of calls.values()) {
    const parsed = parseArguments(call.arguments)
    if (parsed !== undefined) {
      chunks.push({
        type: "tool-call-done",
        id: call.id,
        arguments: parsed,
        ...(call.extraContent === undefined ? {} : { extraContent: call.extraContent }),
      })
    }
  }
  return chunks
}

interface StreamState {
  readonly calls: Map<number, WireCall>
  readonly details: ProviderReasoningDetail[]
  readonly indexed: Map<number, ProviderReasoningDetail>
  finish: unknown
  usage: Json
  sawContent: boolean
  sawReasoning: boolean
}

// Prompts section 6.3: with exclude, reasoning is used by the model but not returned.
const choiceChunks = function* (choice: Json, state: StreamState, exclude: boolean): Generator<ProviderStreamChunk> {
  const delta = Predicate.isObject(choice.delta) ? choice.delta : {}
  if (!exclude) {
    addDetails(state.details, state.indexed, delta.reasoning_details)
    const reasoning = reasoningText(delta)
    if (reasoning !== undefined && reasoning !== "") {
      state.sawReasoning = true
      yield { type: "reasoning-delta", delta: reasoning }
    }
  }
  if (typeof delta.content === "string" && delta.content !== "") {
    state.sawContent = true
    yield { type: "content-delta", delta: delta.content }
  }
  yield* collectToolCallDeltas(state.calls, delta.tool_calls)
  if (Predicate.isNotNullish(choice.finish_reason)) {
    state.finish = choice.finish_reason
  }
}

// A call whose argument text is not a JSON object gets no tool-call-done, so the runtime never runs it. A stream
// that ends before a choice names its finish reason was cut off, so it ends in a retryable error, not a finish.
const closingChunks = function* (
  state: StreamState,
  usage: ChatDialect["usage"],
  origin: ErrorOrigin,
): Generator<ProviderStreamChunk> {
  if (state.finish === undefined) {
    throw new ProviderError(
      "The endpoint ended the stream without a finish reason",
      "server_error",
      undefined,
      undefined,
      {
        origin,
      },
    )
  }
  if (state.sawReasoning) {
    yield { type: "reasoning-done" }
  }
  if (state.sawContent) {
    yield { type: "content-done" }
  }
  yield* finalizeToolCalls(state.calls)
  yield {
    type: "finish",
    finishReason: finishReason(state.finish),
    usage: usage(state.usage),
    ...(state.details.length === 0 ? {} : { reasoningDetails: state.details }),
  }
}

// The response ID is the first one an event's JSON or its SSE id field carries.
const streamChunks = async function* (
  body: ReadableStream<Uint8Array>,
  exclude: boolean,
  dialect: ChatDialect,
  capture: (responseId: string) => void,
): AsyncGenerator<ProviderStreamChunk> {
  const state: StreamState = {
    calls: new Map(),
    details: [],
    indexed: new Map(),
    finish: undefined,
    usage: {},
    sawContent: false,
    sawReasoning: false,
  }
  for await (const { id, data } of jsonDataEvents(body)) {
    const parsed = parseEvent(data)
    if (parsed.kind === "error") {
      yield parsed.chunk
      return
    }
    if (parsed.kind === "ignore") {
      continue
    }
    const { event } = parsed
    const responseId = typeof event.id === "string" ? event.id : id
    if (responseId !== undefined) {
      capture(responseId)
    }
    if (Predicate.isNotNullish(event.usage)) {
      state.usage = event
    }
    const choice = firstChoice(event)
    if (choice !== undefined) {
      yield* choiceChunks(choice, state, exclude)
    }
  }
  yield* closingChunks(state, dialect.usage, dialect.origin)
}

const responseOf = (body: unknown, exclude: boolean, dialect: ChatDialect): ProviderResponse => {
  if (!Predicate.isObject(body) || !Array.isArray(body.choices) || !Predicate.isObject(body.choices[0])) {
    throw new ProviderError("The endpoint sent no completion choice", "unknown", undefined, undefined, {
      origin: dialect.origin,
    })
  }
  const [choice] = body.choices
  const message = Predicate.isObject(choice.message) ? choice.message : {}
  const toolCalls: ProviderToolCallPart[] = []
  for (const part of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    if (!Predicate.isObject(part) || !Predicate.isObject(part.function)) {
      continue
    }
    const text = typeof part.function.arguments === "string" ? part.function.arguments : ""
    const parsed = parseArguments(text)
    if (parsed === undefined) {
      throw new ProviderError(
        `The model returned arguments for ${String(part.function.name)} that are not a JSON object`,
        "unknown",
        undefined,
        undefined,
        { origin: dialect.origin },
      )
    }
    toolCalls.push({
      id: String(part.id),
      name: String(part.function.name),
      arguments: parsed,
      ...(Predicate.isObject(part.extra_content) ? { extraContent: part.extra_content } : {}),
    })
  }
  const reasoning = exclude ? undefined : reasoningText(message)
  const details: ProviderReasoningDetail[] = []
  if (!exclude) {
    addDetails(details, new Map(), message.reasoning_details)
  }
  return {
    content: typeof message.content === "string" ? message.content : null,
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(details.length === 0 ? {} : { reasoningDetails: details }),
    ...(toolCalls.length === 0 ? {} : { toolCalls }),
    finishReason: finishReason(choice.finish_reason),
    usage: dialect.usage(body),
    ...(typeof body.id === "string" ? { metadata: { requestId: body.id } } : {}),
  }
}

// The parts of a chat completions endpoint that differ between the endpoints that speak it.
export interface ChatDialect {
  readonly name: string
  readonly origin: ErrorOrigin
  readonly defaultBaseUrl: string
  readonly headers: (config: ProviderFactoryConfig) => Record<string, string>
  readonly body: (request: ProviderRequest, stream: boolean) => Json
  // Reads the usage of the response, or of the stream event that carried it.
  readonly usage: (holder: Json) => ProviderUsage
}

export const bearerHeaders = (config: ProviderFactoryConfig): Record<string, string> => ({
  ...config.defaultHeaders,
  ...(config.apiKey === "" ? {} : { authorization: `Bearer ${config.apiKey}` }),
})

const listedModel = (item: unknown): ProviderModelInfo[] =>
  Predicate.isObject(item) && typeof item.id === "string"
    ? [{ id: item.id, name: typeof item.name === "string" ? item.name : item.id }]
    : []

const supportsModel = (modelId: string) => typeof modelId === "string" && modelId.trim() !== ""

export const chatCompletions = (config: ProviderFactoryConfig, dialect: ChatDialect) => {
  const endpoint = endpointOf(config, dialect.origin, dialect.defaultBaseUrl, dialect.headers(config))
  const getModels = async (filter?: string) =>
    filterModels(listOf(await getJson(endpoint, "/models")).flatMap(listedModel), filter)
  return {
    name: dialect.name,
    specificationVersion: "1",
    generate: async (request) => {
      const sent = await postJson(endpoint, "/chat/completions", dialect.body(request, false), request.signal)
      return responseOf(await readJson(sent), request.reasoning?.exclude === true, dialect)
    },
    stream: async (request) => {
      const sent = await postJson(endpoint, "/chat/completions", dialect.body(request, true), request.signal)
      const body = bodyOf(sent, dialect.origin)
      const exclude = request.reasoning?.exclude === true
      return guardedStream((capture) => streamChunks(body, exclude, dialect, capture), sent.fail)
    },
    supportsModel,
    getModels,
    getModelsPage: async (query) => modelsPage(getModels, query),
    inspectRequest: async (request) => inspection(endpoint, "/chat/completions", dialect.body(request, false)),
  } satisfies LLMProviderInterface
}

const OPENAI: ChatDialect = {
  name: NAME,
  origin: ORIGIN,
  defaultBaseUrl: "https://api.openai.com/v1",
  headers: bearerHeaders,
  body: requestBody,
  usage: (holder) => usageOf(holder.usage),
}

const ICON = svgToDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><circle cx="12" cy="12" r="10" fill="none" stroke="#10a37f" stroke-width="2"/><path d="M8 12h8M12 8v8" stroke="#10a37f" stroke-width="2"/></svg>',
)

export const openaiCompatible: ProviderFactoryWithOptions = Object.assign(
  (config: ProviderFactoryConfig): LLMProviderInterface => ({
    ...chatCompletions(config, OPENAI),
    getIcon: () => ICON,
  }),
  {
    configSlots: {
      apiKey: {
        type: "secret",
        required: false,
        defaultEnv: "OPENAI_API_KEY",
        description: "API key sent as a bearer token. A local server may need none.",
      },
      baseUrl: {
        type: "url",
        required: false,
        default: "https://api.openai.com/v1",
        defaultEnv: "OPENAI_BASE_URL",
        description: "Base URL of the chat completions API, without /chat/completions.",
      },
      timeout: { type: "number", required: false, description: "Request timeout in milliseconds." },
    } satisfies ProviderConfigSlots,
  },
)
