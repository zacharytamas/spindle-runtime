import { mapReasoningLevel, ProviderError } from "@standardagents/spec"
import type {
  ContentPart,
  FetchLike,
  LLMProviderInterface,
  ProviderAssistantMessage,
  ProviderConfigSlots,
  ProviderErrorCode,
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ProviderFinishReason,
  ProviderMessage,
  ProviderReasoningDetail,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderToolCallPart,
  ProviderToolResultContent,
  ProviderUsage,
} from "@standardagents/spec"
import { Function, Predicate } from "effect"
import { isTimeout } from "#runtime/providers/errors.ts"
import { describeCause } from "#runtime/untrusted.ts"

const NAME = "openai_compatible"
const ORIGIN = `provider:${NAME}` as const

type Json = Record<string, unknown>

// The scheme of a data URL is case-insensitive. Its header is the text before the first comma, or all of it when there
// is no comma, and its payload is the text after that comma.
const dataUrl = (text: string): { readonly header: string; readonly payload?: string } | undefined => {
  if (!/^data:/iu.test(text)) {
    return undefined
  }
  const comma = text.indexOf(",")
  return comma === -1 ? { header: text } : { header: text.slice(0, comma), payload: text.slice(comma + 1) }
}

// A URL parser drops leading and trailing C0 controls and spaces and every tab, CR, and LF. A data URL's fragment
// follows the first "#" and carries no data, so a comma inside it starts no payload.
export const parsedDataUrl = (
  text: string,
): { readonly header: string; readonly payload?: string; readonly fragment?: string } | undefined => {
  let start = 0
  let end = text.length
  while (start < end && (text.codePointAt(start) ?? 0x21) <= 0x20) {
    start++
  }
  while (end > start && (text.codePointAt(end - 1) ?? 0x21) <= 0x20) {
    end--
  }
  const url = text.slice(start, end).replaceAll(/[\t\n\r]/gu, "")
  const hash = url.indexOf("#")
  const parsed = dataUrl(hash === -1 ? url : url.slice(0, hash))
  return parsed === undefined || hash === -1 ? parsed : { ...parsed, fragment: url.slice(hash + 1) }
}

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

const optional = (key: string, value: unknown) => (typeof value === "string" ? { [key]: value } : {})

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

const reasoningEffort = (request: ProviderRequest): { readonly set: boolean; readonly value?: string } => {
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

const codeForStatus = (status: number): ProviderErrorCode => {
  if (status === 408) {
    return "timeout"
  }
  if (status === 429) {
    return "rate_limit"
  }
  if (status === 401 || status === 403) {
    return "auth_error"
  }
  if (status === 400 || status === 404 || status === 422) {
    return "invalid_request"
  }
  if (status >= 500) {
    return "server_error"
  }
  return "unknown"
}

const retryAfterSeconds = (response: Response): number | undefined => {
  const header = response.headers.get("retry-after")
  if (header === null || header.trim() === "") {
    return undefined
  }
  const seconds = Number(header)
  if (!Number.isNaN(seconds)) {
    return Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined
  }
  // Date.parse accepts unrelated strings such as "wait 5" and treats an asctime date as local time.
  const asctime = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/u.test(header)
  if (
    !asctime &&
    !/^[A-Za-z]+, (?:\d{2} [A-Za-z]{3} \d{4}|\d{2}-[A-Za-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/iu.test(header)
  ) {
    return undefined
  }
  const date = Date.parse(asctime ? `${header} GMT` : header)
  return Number.isNaN(date) ? undefined : Math.max(0, (date - Date.now()) / 1000)
}

const httpError = async (response: Response): Promise<ProviderError> => {
  const text = await response.text()
  let detail = text.slice(0, 500)
  try {
    const parsed: unknown = JSON.parse(text)
    if (Predicate.isObject(parsed) && Predicate.isObject(parsed.error) && typeof parsed.error.message === "string") {
      detail = parsed.error.message
    }
  } catch {
    // Non-JSON error bodies keep the raw text slice as detail.
  }
  return new ProviderError(
    `The endpoint answered ${response.status}${detail === "" ? "" : `: ${detail}`}`,
    codeForStatus(response.status),
    response.status,
    retryAfterSeconds(response),
    { origin: ORIGIN },
  )
}

const transportError = (cause: unknown, timedOut: boolean): ProviderError => {
  if (cause instanceof ProviderError) {
    return cause
  }
  if (timedOut) {
    return new ProviderError("The request to the endpoint timed out", "timeout", undefined, undefined, {
      cause,
      origin: ORIGIN,
    })
  }
  return new ProviderError(
    `The request to the endpoint failed: ${describeCause(cause)}`,
    "unknown",
    undefined,
    undefined,
    { cause, origin: ORIGIN },
  )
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

const usageOf = (value: unknown): ProviderUsage => {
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

const eventLines = async function* (body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder()
  let buffer = ""
  for await (const bytes of body) {
    buffer += decoder.decode(bytes, { stream: true })
    let end = buffer.indexOf("\n")
    while (end !== -1) {
      const line = buffer.slice(0, end).replace(/\r$/u, "")
      buffer = buffer.slice(end + 1)
      yield line
      end = buffer.indexOf("\n")
    }
  }
  buffer += decoder.decode()
  if (buffer !== "") {
    yield buffer.replace(/\r$/u, "")
  }
}

const isJson = (text: string) => {
  try {
    JSON.parse(text)
    return true
  } catch {
    return false
  }
}

// Data that is complete JSON is delivered at once, because some endpoints send no blank line between events and an
// event must not wait for the one after it. Data that is not complete yet is joined to the next data line with a
// newline, as the event-stream standard says, until it is complete or a blank line, the sentinel, or the end of
// the stream delivers what there is.
const serverSentEvents = async function* (body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  let pending: string | undefined
  for await (const line of eventLines(body)) {
    if (line !== "" && !line.startsWith("data:")) {
      continue
    }
    const data = line === "" ? undefined : line.slice(5).trimStart()
    if (data === undefined || data === "[DONE]") {
      if (pending !== undefined) {
        yield pending
      }
      pending = undefined
      if (data !== undefined) {
        return
      }
      continue
    }
    // An empty field with nothing buffered would only start an event that holds no data.
    if (pending === undefined && data === "") {
      continue
    }
    pending = pending === undefined ? data : `${pending}\n${data}`
    if (isJson(pending)) {
      yield pending
      pending = undefined
    }
  }
  if (pending !== undefined) {
    yield pending
  }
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

// A call whose argument text is not a JSON object gets no tool-call-done, so the runtime never runs it. A stream
// that ends before a choice names its finish reason was cut off, so it ends in a retryable error, not a finish.
// Prompts section 6.3: with exclude, reasoning is used by the model but not returned.
const streamChunks = async function* (
  body: ReadableStream<Uint8Array>,
  exclude: boolean,
): AsyncGenerator<ProviderStreamChunk> {
  const calls = new Map<number, WireCall>()
  const details: ProviderReasoningDetail[] = []
  const indexed = new Map<number, ProviderReasoningDetail>()
  let finish: unknown
  let usage: unknown
  let sawContent = false
  let sawReasoning = false
  for await (const data of serverSentEvents(body)) {
    const parsed = parseEvent(data)
    if (parsed.kind === "error") {
      yield parsed.chunk
      return
    }
    if (parsed.kind === "ignore") {
      continue
    }
    const { event } = parsed
    if (Predicate.isNotNullish(event.usage)) {
      usage = event.usage
    }
    const choice = firstChoice(event)
    if (choice === undefined) {
      continue
    }
    const delta = Predicate.isObject(choice.delta) ? choice.delta : {}
    if (!exclude) {
      addDetails(details, indexed, delta.reasoning_details)
      const reasoning = reasoningText(delta)
      if (reasoning !== undefined && reasoning !== "") {
        sawReasoning = true
        yield { type: "reasoning-delta", delta: reasoning }
      }
    }
    if (typeof delta.content === "string" && delta.content !== "") {
      sawContent = true
      yield { type: "content-delta", delta: delta.content }
    }
    yield* collectToolCallDeltas(calls, delta.tool_calls)
    if (Predicate.isNotNullish(choice.finish_reason)) {
      finish = choice.finish_reason
    }
  }
  if (finish === undefined) {
    throw new ProviderError(
      "The endpoint ended the stream without a finish reason",
      "server_error",
      undefined,
      undefined,
      {
        origin: ORIGIN,
      },
    )
  }
  if (sawReasoning) {
    yield { type: "reasoning-done" }
  }
  if (sawContent) {
    yield { type: "content-done" }
  }
  yield* finalizeToolCalls(calls)
  yield {
    type: "finish",
    finishReason: finishReason(finish),
    usage: usageOf(usage),
    ...(details.length === 0 ? {} : { reasoningDetails: details }),
  }
}

const guarded = async function* (
  chunks: AsyncIterable<ProviderStreamChunk>,
  fail: (cause: unknown) => ProviderError,
): AsyncGenerator<ProviderStreamChunk> {
  try {
    yield* chunks
  } catch (error) {
    throw fail(error)
  }
}

const responseOf = (body: unknown, exclude: boolean): ProviderResponse => {
  if (!Predicate.isObject(body) || !Array.isArray(body.choices) || !Predicate.isObject(body.choices[0])) {
    throw new ProviderError("The endpoint sent no completion choice", "unknown", undefined, undefined, {
      origin: ORIGIN,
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
        { origin: ORIGIN },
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
    usage: usageOf(body.usage),
    ...(typeof body.id === "string" ? { metadata: { requestId: body.id } } : {}),
  }
}

export const openaiCompatible: ProviderFactoryWithOptions = Object.assign(
  (config: ProviderFactoryConfig): LLMProviderInterface => {
    const send: FetchLike = config.fetch ?? ((input, init) => fetch(input, init))
    const baseUrl = (typeof config.baseUrl === "string" ? config.baseUrl : "https://api.openai.com/v1").replace(
      /\/+$/u,
      "",
    )
    // The timeout covers the body too, so a failure while reading it is classified like a failed send. A timeout
    // that the transport raises counts too, and a cancelled request never does.
    const post = async (request: ProviderRequest, stream: boolean) => {
      const headers: Record<string, string> = { ...config.defaultHeaders, "content-type": "application/json" }
      if (config.apiKey !== "") {
        headers.authorization = `Bearer ${config.apiKey}`
      }
      const timeout = typeof config.timeout === "number" ? AbortSignal.timeout(config.timeout) : undefined
      const signals = [request.signal, timeout].filter((signal) => signal !== undefined)
      const signal = signals.length === 0 ? undefined : AbortSignal.any(signals)
      const fail = (cause: unknown) =>
        transportError(cause, request.signal?.aborted !== true && (timeout?.aborted === true || isTimeout(cause)))
      let response: Response
      try {
        response = await send(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody(request, stream)),
          ...(signal === undefined ? {} : { signal }),
        })
        if (!response.ok) {
          throw await httpError(response)
        }
      } catch (error) {
        throw fail(error)
      }
      return { response, fail }
    }
    return {
      name: NAME,
      specificationVersion: "1",
      generate: async (request) => {
        const { response, fail } = await post(request, false)
        const body: unknown = await response.json().catch((error: unknown) => {
          throw fail(error)
        })
        return responseOf(body, request.reasoning?.exclude === true)
      },
      stream: async (request) => {
        const { response, fail } = await post(request, true)
        if (response.body === null) {
          throw new ProviderError("The endpoint sent no response body", "server_error", response.status, undefined, {
            origin: ORIGIN,
          })
        }
        return guarded(streamChunks(response.body, request.reasoning?.exclude === true), fail)
      },
    }
  },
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
