import { defineTool, ProviderError } from "@standardagents/spec"
import type {
  ContentPart,
  LLMProviderInterface,
  ProviderAssistantMessage,
  ProviderErrorCode,
  ProviderExecutedToolResult,
  ProviderFactoryConfig,
  ProviderFactoryWithOptions,
  ProviderFinishReason,
  ProviderMessage,
  ProviderReasoningDetail,
  ProviderRequest,
  ProviderResponse,
  ProviderStreamChunk,
  ProviderTool,
  ProviderToolCallPart,
  ProviderToolMessage,
  ProviderUsage,
  ProviderWebSearchResult,
} from "@standardagents/spec"
import { Predicate } from "effect"
import { Base64 } from "effect/encoding"
import { z } from "zod"
import { identifyBuiltin, OPENROUTER_URL } from "#runtime/providers/connection.ts"
import {
  bodyOf,
  closingChunks,
  connectionSlots,
  defined,
  incompleteStream,
  listedModels,
  endpointOf,
  filterModels,
  getJson,
  guardedStream,
  inspection,
  listOf,
  mergeHeaders,
  modelsPage,
  parsedDataUrl,
  postJson,
  readJson,
  sseEvents,
  svgToDataUri,
} from "#runtime/providers/http.ts"
import type { Endpoint, Json } from "#runtime/providers/http.ts"
import { reasoningEffort } from "#runtime/providers/openai-compatible.ts"
import type { Route } from "#runtime/providers/routes.ts"
import { someIndex } from "#runtime/untrusted.ts"

const NAME = "anthropic"
const ORIGIN = `provider:${NAME}` as const
const DEFAULT_BASE_URL = "https://api.anthropic.com/v1"
const API_VERSION = "2023-06-01"
const FORMAT = "anthropic-claude-v1"
const DEFAULT_MAX_TOKENS = 4096
const MIN_THINKING_BUDGET = 1024

// Anthropic runs these tools itself. A provider tool with another name is sent with its name as its type.
const SERVER_TOOLS: Readonly<Record<string, string>> = { web_search: "web_search_20250305" }

const options = z
  .object({
    thinking: z
      .discriminatedUnion("type", [
        z.object({ type: z.literal("enabled"), budget_tokens: z.number().int().min(MIN_THINKING_BUDGET) }).loose(),
        z.object({ type: z.literal("disabled") }).loose(),
        z.object({ type: z.literal("adaptive") }).loose(),
      ])
      .optional(),
    metadata: z.object({ user_id: z.string().optional() }).loose().optional(),
    betas: z.array(z.string()).optional(),
    service_tier: z.enum(["auto", "standard_only"]).optional(),
    top_k: z.number().int().nonnegative().optional(),
  })
  .loose()

const UTF8_ENCODER = new TextEncoder()
const HEX_PAIR = /^[0-9a-fA-F]{2}$/u

// Flush plain UTF-8 segments intact so surrogate pairs stay whole while decoding raw %XX octets directly into bytes.
const percentDecodeBytes = (payload: string): Uint8Array => {
  const bytes: number[] = []
  let plainStart = 0
  const flushPlain = (end: number) => {
    if (end > plainStart) {
      for (const byte of UTF8_ENCODER.encode(payload.slice(plainStart, end))) {
        bytes.push(byte)
      }
    }
  }
  for (let index = 0; index < payload.length; index += 1) {
    if (payload.codePointAt(index) === 37 && HEX_PAIR.test(payload.slice(index + 1, index + 3))) {
      flushPlain(index)
      bytes.push(Number.parseInt(payload.slice(index + 1, index + 3), 16))
      index += 2
      plainStart = index + 1
    }
  }
  flushPlain(payload.length)
  return Uint8Array.from(bytes)
}

const base64Source = (mediaType: string, data: string): Json => {
  const url = parsedDataUrl(data)
  if (url?.payload === undefined) {
    return { type: "base64", media_type: mediaType, data }
  }
  const declared = (url.header.slice(5).split(";")[0] ?? "").trim()
  const resolvedType = declared === "" ? mediaType : declared
  const resolvedData = /;base64$/iu.test(url.header) ? url.payload : Base64.encode(percentDecodeBytes(url.payload))
  return {
    type: "base64",
    media_type: resolvedType,
    data: resolvedData,
  }
}

const contentBlock = (part: ContentPart): Json => {
  switch (part.type) {
    case "text": {
      return { type: "text", text: part.text }
    }
    case "image": {
      return { type: "image", source: base64Source(part.mediaType, part.data) }
    }
    case "image_url": {
      const { url } = part.image_url
      return parsedDataUrl(url)?.payload === undefined
        ? { type: "image", source: { type: "url", url } }
        : { type: "image", source: base64Source("image/png", url) }
    }
    default: {
      return { type: "document", source: base64Source(part.mediaType, part.data) }
    }
  }
}

const blocksOf = (content: string | readonly ContentPart[]): Json[] =>
  typeof content === "string" ? [{ type: "text", text: content }] : content.map(contentBlock)

const toolResultBlock = (message: ProviderToolMessage): Json => {
  const { content } = message
  const block: Json = { type: "tool_result", tool_use_id: message.toolCallId }
  if (typeof content === "string" || Array.isArray(content)) {
    return { ...block, content: typeof content === "string" ? content : content.map(contentBlock) }
  }
  return content.type === "error"
    ? { ...block, content: content.error, is_error: true }
    : { ...block, content: content.text }
}

// Messages section 1.3: earlier reasoning goes back in the blocks it arrived in, signed thinking and redacted thinking.
const reasoningBlocks = (details: readonly ProviderReasoningDetail[] | undefined): Json[] =>
  (details ?? []).flatMap((detail): Json[] => {
    if (detail.data === undefined || (detail.format !== undefined && detail.format !== FORMAT)) {
      return []
    }
    return detail.type === "encrypted"
      ? [{ type: "redacted_thinking", data: detail.data }]
      : [{ type: "thinking", thinking: detail.text ?? "", signature: detail.data }]
  })

const assistantBlocks = (message: ProviderAssistantMessage): Json[] => [
  ...reasoningBlocks(message.reasoningDetails),
  ...(typeof message.content === "string" && message.content !== "" ? [{ type: "text", text: message.content }] : []),
  ...(message.toolCalls ?? []).map((call) => ({
    type: "tool_use",
    id: call.id,
    name: call.name,
    input: call.arguments,
  })),
]

// System text goes to the top-level system field. Tool results travel in user turns, and consecutive turns of one
// role are joined, because the Messages API expects the roles to alternate.
const conversation = (messages: readonly ProviderMessage[]) => {
  const system: string[] = []
  const turns: { role: "user" | "assistant"; content: Json[] }[] = []
  const add = (role: "user" | "assistant", content: Json[]) => {
    const last = turns.at(-1)
    if (last?.role === role) {
      // A loop, not push(...content), so a message with many parts cannot overflow the call stack.
      for (const block of content) {
        last.content.push(block)
      }
    } else {
      turns.push({ role, content })
    }
  }
  for (const message of messages) {
    if (message.role === "system") {
      system.push(message.content)
    } else if (message.role === "user") {
      add("user", blocksOf(message.content))
    } else if (message.role === "tool") {
      add("user", [toolResultBlock(message)])
    } else {
      add("assistant", assistantBlocks(message))
    }
  }
  return { system: system.join("\n\n"), messages: turns }
}

const nativeTool = (tool: ProviderTool): Json => {
  const { name, description, parameters } = tool.function
  if (tool.executionMode === "provider") {
    return { type: SERVER_TOOLS[name] ?? name, name }
  }
  return { name, description, input_schema: parameters ?? { type: "object", properties: {} } }
}

const toolChoice = (request: ProviderRequest): Json | undefined => {
  const choice = request.toolChoice
  const disable = request.parallelToolCalls === false ? { disable_parallel_tool_use: true } : {}
  if (choice === undefined) {
    return request.parallelToolCalls === false ? { type: "auto", ...disable } : undefined
  }
  if (typeof choice === "object") {
    return { type: "tool", name: choice.name, ...disable }
  }
  return choice === "none" ? { type: "none" } : { type: choice === "required" ? "any" : "auto", ...disable }
}

// Ensure any enabled thinking configuration (canonical or native) meets the API minimum budget and leaves room above
// it for output tokens while preserving extra fields such as display.
const enforceThinkingCeiling = (body: Json) => {
  if (!Predicate.isObject(body.thinking) || body.thinking.type !== "enabled") {
    return
  }
  const raw =
    typeof body.thinking.budget_tokens === "number" && Number.isFinite(body.thinking.budget_tokens)
      ? body.thinking.budget_tokens
      : MIN_THINKING_BUDGET
  const budget = Math.max(MIN_THINKING_BUDGET, Math.trunc(raw))
  body.thinking = { ...body.thinking, type: "enabled", budget_tokens: budget }
  body.max_tokens = Math.max(typeof body.max_tokens === "number" ? body.max_tokens : DEFAULT_MAX_TOKENS, budget + 1)
}

// Prompts section 6.3: maxTokens is the thinking budget, raised to the API minimum, and the output ceiling must stay
// above the budget. A level that maps to null or "disabled" turns thinking off.
const applyThinking = (body: Json, request: ProviderRequest) => {
  const { reasoning } = request
  if (reasoning !== undefined) {
    const effort = reasoningEffort(request)
    if (effort.set && (effort.value === undefined || effort.value === "disabled")) {
      delete body.thinking
      return
    }
    const existing = Predicate.isObject(body.thinking) ? body.thinking : {}
    const asked = typeof reasoning.maxTokens === "number" && reasoning.maxTokens > 0 ? reasoning.maxTokens : undefined
    if (asked !== undefined || effort.value !== undefined) {
      const existingBudget =
        typeof existing.budget_tokens === "number" && Number.isFinite(existing.budget_tokens)
          ? existing.budget_tokens
          : MIN_THINKING_BUDGET
      const budget = Math.max(MIN_THINKING_BUDGET, Math.trunc(asked ?? existingBudget))
      body.thinking = { ...existing, type: "enabled", budget_tokens: budget }
    }
  }
  enforceThinkingCeiling(body)
}

const requestBody = (request: ProviderRequest, stream: boolean): Json => {
  const { betas: _betas, ...passed } = request.providerOptions ?? {}
  const { system, messages } = conversation(request.messages)
  const body: Json = {
    ...passed,
    model: request.model,
    messages,
    max_tokens: request.maxOutputTokens ?? DEFAULT_MAX_TOKENS,
    ...(system === "" ? {} : { system }),
    ...defined("temperature", request.temperature),
    ...defined("top_p", request.topP),
    ...defined("top_k", request.topK),
    ...defined("stop_sequences", request.stopSequences),
  }
  if (request.user !== undefined) {
    body.metadata = { ...(Predicate.isObject(body.metadata) ? body.metadata : {}), user_id: request.user }
  }
  const tools = request.tools ?? []
  if (tools.length > 0) {
    body.tools = tools.map(nativeTool)
    const choice = toolChoice(request)
    if (choice !== undefined) {
      body.tool_choice = choice
    }
  }
  applyThinking(body, request)
  if (stream) {
    body.stream = true
  }
  return body
}

const headersOf = (config: ProviderFactoryConfig, request?: ProviderRequest): Record<string, string> => {
  const betas = request?.providerOptions?.betas
  return mergeHeaders(
    {
      ...(config.apiKey === "" ? {} : { "x-api-key": config.apiKey }),
      "anthropic-version": API_VERSION,
      ...(Array.isArray(betas) && betas.length > 0 ? { "anthropic-beta": betas.join(",") } : {}),
    },
    config.defaultHeaders,
  )
}

const FINISH_REASONS: Readonly<Record<string, ProviderFinishReason>> = {
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_calls",
  refusal: "content_filter",
}

const finishReason = (value: unknown): ProviderFinishReason =>
  (typeof value === "string" ? FINISH_REASONS[value] : undefined) ?? "stop"

const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0)

// Anthropic counts cache reads and cache writes apart from the other input tokens. All three are prompt tokens.
const usageOf = (usage: Json): ProviderUsage => {
  const cached = count(usage.cache_read_input_tokens)
  const promptTokens = count(usage.input_tokens) + cached + count(usage.cache_creation_input_tokens)
  const completionTokens = count(usage.output_tokens)
  return {
    promptTokens,
    completionTokens,
    totalTokens: promptTokens + completionTokens,
    ...(typeof usage.cache_read_input_tokens === "number" ? { cachedTokens: cached } : {}),
  }
}

const ERROR_CODES: Readonly<Record<string, ProviderErrorCode>> = {
  overloaded_error: "server_error",
  api_error: "server_error",
  rate_limit_error: "rate_limit",
  authentication_error: "auth_error",
  permission_error: "auth_error",
  invalid_request_error: "invalid_request",
  not_found_error: "invalid_request",
  request_too_large: "invalid_request",
}

const errorChunk = (error: unknown): ProviderStreamChunk => {
  const fields = Predicate.isObject(error) ? error : {}
  const type = typeof fields.type === "string" ? fields.type : "unknown"
  return {
    type: "error",
    error: typeof fields.message === "string" ? `${type}: ${fields.message}` : type,
    code: ERROR_CODES[type] ?? "unknown",
  }
}

interface ServerUse {
  readonly id: string
  readonly name: string
  input: Json
}

const sourcesOf = (content: unknown) =>
  (Array.isArray(content) ? content : []).flatMap((item) =>
    Predicate.isObject(item) && typeof item.url === "string"
      ? [{ type: "url" as const, url: item.url, ...(typeof item.title === "string" ? { title: item.title } : {}) }]
      : [],
  )

// Providers section 5: a search the API ran is reported as a provider tool, never as a call for the runtime to run.
const serverResult = (use: ServerUse, block: Json) => {
  const status = Array.isArray(block.content) ? ("completed" as const) : ("failed" as const)
  const query = typeof use.input.query === "string" ? use.input.query : undefined
  const actions = [
    { type: "search" as const, ...(query === undefined ? {} : { query }), sources: sourcesOf(block.content) },
  ]
  const search: ProviderWebSearchResult = { id: use.id, status, actions }
  const tool: ProviderExecutedToolResult = {
    id: use.id,
    name: use.name,
    type: use.name,
    provider: NAME,
    status,
    result: { input: use.input, actions, results: Array.isArray(block.content) ? block.content : [] },
  }
  return { search, tool }
}

const useOf = (block: Json): ServerUse => ({
  id: String(block.id),
  name: String(block.name),
  input: Predicate.isObject(block.input) ? block.input : {},
})

const resultUse = (uses: ReadonlyMap<string, ServerUse>, block: Json): ServerUse =>
  uses.get(String(block.tool_use_id)) ?? { id: String(block.tool_use_id), name: "web_search", input: {} }

const detailOfBlock = (block: Json): ProviderReasoningDetail | undefined => {
  if (block.type === "thinking") {
    return { type: "text", text: String(block.thinking ?? ""), data: String(block.signature ?? ""), format: FORMAT }
  }
  return block.type === "redacted_thinking"
    ? { type: "encrypted", data: String(block.data ?? ""), format: FORMAT }
    : undefined
}

interface Collected {
  readonly text: string[]
  readonly thinking: string[]
  readonly details: ProviderReasoningDetail[]
  readonly toolCalls: ProviderToolCallPart[]
  readonly providerTools: ProviderExecutedToolResult[]
  readonly uses: Map<string, ServerUse>
}

const collect = (found: Collected, block: Json) => {
  const detail = detailOfBlock(block)
  if (detail !== undefined) {
    found.details.push(detail)
    if (detail.text !== undefined) {
      found.thinking.push(detail.text)
    }
  } else if (block.type === "text" && typeof block.text === "string") {
    found.text.push(block.text)
  } else if (block.type === "tool_use") {
    const use = useOf(block)
    found.toolCalls.push({ id: use.id, name: use.name, arguments: use.input })
  } else if (block.type === "server_tool_use") {
    const use = useOf(block)
    found.uses.set(use.id, use)
  } else if (typeof block.type === "string" && block.type.endsWith("_tool_result")) {
    found.providerTools.push(serverResult(resultUse(found.uses, block), block).tool)
  }
}

const responseOf = (body: unknown, exclude: boolean): ProviderResponse => {
  if (!Predicate.isObject(body) || !Array.isArray(body.content)) {
    throw new ProviderError("The endpoint sent no message content", "unknown", undefined, undefined, { origin: ORIGIN })
  }
  const found: Collected = { text: [], thinking: [], details: [], toolCalls: [], providerTools: [], uses: new Map() }
  for (const block of body.content) {
    if (Predicate.isObject(block)) {
      collect(found, block)
    }
  }
  return {
    content: found.text.length === 0 ? null : found.text.join(""),
    ...(exclude || found.thinking.length === 0 ? {} : { reasoning: found.thinking.join("") }),
    ...(exclude || found.details.length === 0 ? {} : { reasoningDetails: found.details }),
    ...(found.toolCalls.length === 0 ? {} : { toolCalls: found.toolCalls }),
    ...(found.providerTools.length === 0 ? {} : { providerTools: found.providerTools }),
    finishReason: finishReason(body.stop_reason),
    usage: usageOf(Predicate.isObject(body.usage) ? body.usage : {}),
    ...(typeof body.id === "string" ? { metadata: { responseId: body.id } } : {}),
  }
}

interface OpenBlock {
  readonly start: Json
  text: string
  signature: string
  json: string
}

interface StreamState {
  readonly blocks: Map<number, OpenBlock>
  readonly details: ProviderReasoningDetail[]
  readonly uses: Map<string, ServerUse>
  usage: Json
  stop: unknown
  sawContent: boolean
  sawReasoning: boolean
  readonly exclude: boolean
}

const parsedInput = (open: OpenBlock): Json | undefined => {
  if (open.json === "") {
    return Predicate.isObject(open.start.input) ? open.start.input : {}
  }
  try {
    const parsed: unknown = JSON.parse(open.json)
    return Predicate.isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

const blockStarted = function* (state: StreamState, block: Json): Generator<ProviderStreamChunk> {
  if (block.type === "text" && typeof block.text === "string" && block.text !== "") {
    state.sawContent = true
    yield { type: "content-delta", delta: block.text }
  } else if (
    block.type === "thinking" &&
    typeof block.thinking === "string" &&
    block.thinking !== "" &&
    !state.exclude
  ) {
    state.sawReasoning = true
    yield { type: "reasoning-delta", delta: block.thinking }
  } else if (block.type === "tool_use") {
    yield { type: "tool-call-start", id: String(block.id), name: String(block.name) }
  } else if (typeof block.type === "string" && block.type.endsWith("_tool_result")) {
    const { search, tool } = serverResult(resultUse(state.uses, block), block)
    if (tool.name === "web_search") {
      yield { type: "web-search-done", result: search }
    }
    yield { type: "provider-tool-done", tool }
  }
}

const blockDelta = function* (state: StreamState, open: OpenBlock, delta: Json): Generator<ProviderStreamChunk> {
  if (delta.type === "text_delta" && typeof delta.text === "string" && delta.text !== "") {
    state.sawContent = true
    yield { type: "content-delta", delta: delta.text }
  } else if (delta.type === "thinking_delta" && typeof delta.thinking === "string") {
    open.text += delta.thinking
    if (!state.exclude && delta.thinking !== "") {
      state.sawReasoning = true
      yield { type: "reasoning-delta", delta: delta.thinking }
    }
  } else if (delta.type === "signature_delta" && typeof delta.signature === "string") {
    open.signature += delta.signature
  } else if (delta.type === "input_json_delta" && typeof delta.partial_json === "string") {
    open.json += delta.partial_json
    if (open.start.type === "tool_use" && delta.partial_json !== "") {
      yield { type: "tool-call-delta", id: String(open.start.id), argumentsDelta: delta.partial_json }
    }
  }
}

// A call whose argument text is not a JSON object gets no tool-call-done, so the runtime never runs it.
const blockStopped = function* (state: StreamState, open: OpenBlock): Generator<ProviderStreamChunk> {
  const { start } = open
  if (start.type === "thinking") {
    state.details.push({ type: "text", text: open.text, data: open.signature, format: FORMAT })
  } else if (start.type === "redacted_thinking") {
    state.details.push({ type: "encrypted", data: String(start.data ?? ""), format: FORMAT })
  } else if (start.type === "tool_use") {
    const input = parsedInput(open)
    if (input !== undefined) {
      yield { type: "tool-call-done", id: String(start.id), arguments: input }
    }
  } else if (start.type === "server_tool_use") {
    const use = useOf(start)
    use.input = parsedInput(open) ?? use.input
    state.uses.set(use.id, use)
  }
}

const indexOf = (event: Json) => (typeof event.index === "number" ? event.index : -1)

const eventChunks = function* (state: StreamState, event: Json): Generator<ProviderStreamChunk> {
  if (event.type === "content_block_start" && Predicate.isObject(event.content_block)) {
    const block = event.content_block
    state.blocks.set(indexOf(event), {
      start: block,
      text: block.type === "thinking" && typeof block.thinking === "string" ? block.thinking : "",
      signature: block.type === "thinking" && typeof block.signature === "string" ? block.signature : "",
      json: "",
    })
    yield* blockStarted(state, block)
    return
  }
  const open = state.blocks.get(indexOf(event))
  if (event.type === "content_block_delta" && open !== undefined && Predicate.isObject(event.delta)) {
    yield* blockDelta(state, open, event.delta)
  } else if (event.type === "content_block_stop" && open !== undefined) {
    yield* blockStopped(state, open)
  } else if (event.type === "message_delta") {
    state.usage = { ...state.usage, ...(Predicate.isObject(event.usage) ? event.usage : {}) }
    if (Predicate.isObject(event.delta) && Predicate.isNotNullish(event.delta.stop_reason)) {
      state.stop = event.delta.stop_reason
    }
  }
}

const parseData = (data: string): Json | undefined => {
  try {
    const parsed: unknown = JSON.parse(data)
    return Predicate.isObject(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

type Frame =
  | { readonly kind: "event"; readonly event: Json }
  | { readonly kind: "error"; readonly chunk: ProviderStreamChunk }

// An event that is not JSON, or an error event, ends the stream with an error chunk.
const frameOf = (data: string, sseEvent: string): Frame => {
  const event = parseData(data)
  if (event === undefined) {
    return {
      kind: "error",
      chunk: { type: "error", error: `The endpoint sent an event that is not JSON: ${data.slice(0, 200)}` },
    }
  }
  if (event.type === "error" || sseEvent === "error") {
    return { kind: "error", chunk: errorChunk(Predicate.isObject(event.error) ? event.error : event) }
  }
  return { kind: "event", event }
}

// The response ID is the message ID that message_start carries, or the SSE id field when the message has none.
const messageStarted = (
  state: StreamState,
  event: Json,
  frameId: string | undefined,
  capture: (id: string) => void,
) => {
  const message = event.type === "message_start" && Predicate.isObject(event.message) ? event.message : undefined
  if (message !== undefined) {
    state.usage = Predicate.isObject(message.usage) ? message.usage : {}
  }
  const responseId = typeof message?.id === "string" && message.id !== "" ? message.id : frameId
  if (responseId !== undefined) {
    capture(responseId)
  }
}

const streamChunks = async function* (
  body: ReadableStream<Uint8Array>,
  exclude: boolean,
  capture: (responseId: string) => void,
): AsyncGenerator<ProviderStreamChunk> {
  const state: StreamState = {
    blocks: new Map(),
    details: [],
    uses: new Map(),
    usage: {},
    stop: undefined,
    sawContent: false,
    sawReasoning: false,
    exclude,
  }
  for await (const { event, id, data } of sseEvents(body)) {
    const frame = frameOf(data, event)
    if (frame.kind === "error") {
      yield frame.chunk
      return
    }
    messageStarted(state, frame.event, id, capture)
    yield* eventChunks(state, frame.event)
  }
  if (state.stop === undefined) {
    throw incompleteStream(ORIGIN)
  }
  yield* closingChunks(state, [], {
    type: "finish",
    finishReason: finishReason(state.stop),
    usage: usageOf(state.usage),
    ...(exclude || state.details.length === 0 ? {} : { reasoningDetails: state.details }),
  })
}

const ICON = svgToDataUri(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="5" fill="#c96442"/><path d="M7 18l5-12 5 12M9 14h6" fill="none" stroke="#fff" stroke-width="2"/></svg>',
)

const webSearch = defineTool({
  description: "Search the web. Anthropic runs the search and returns its results to the model.",
  args: z.object({ query: z.string() }),
  executionMode: "provider",
  executionProvider: NAME,
  execute: () => {
    throw new Error("web_search runs on the Anthropic API, not in the runtime")
  },
})

const MAX_MODEL_PAGES = 1000

// The model list is paged. Each page names the last model on it, after which the next page starts. Guard against
// repeated cursors or cycles so malformed pagination always terminates cleanly.
const listModels = async (
  endpoint: Endpoint,
  after?: string,
  seenCursors = new Set<string>(),
  seenIds = new Set<string>(),
): Promise<unknown[]> => {
  if (seenCursors.size >= MAX_MODEL_PAGES) {
    return []
  }
  const body = await getJson(
    endpoint,
    after === undefined ? "/models" : `/models?after_id=${encodeURIComponent(after)}`,
  )
  const items: unknown[] = []
  for (const item of listOf(body)) {
    const id = Predicate.isObject(item) && typeof item.id === "string" ? item.id : undefined
    if (id === undefined || !seenIds.has(id)) {
      if (id !== undefined) {
        seenIds.add(id)
      }
      items.push(item)
    }
  }
  const next =
    Predicate.isObject(body) && body.has_more === true && typeof body.last_id === "string" ? body.last_id : undefined
  if (next === undefined || next === after || seenCursors.has(next)) {
    return items
  }
  seenCursors.add(next)
  if (after !== undefined) {
    seenCursors.add(after)
  }
  const rest = await listModels(endpoint, next, seenCursors, seenIds)
  for (const item of rest) {
    items.push(item)
  }
  return items
}

const messagesProvider = (config: ProviderFactoryConfig, remoteModel?: Route["remoteModel"]): LLMProviderInterface => {
  const bodyFor = (request: ProviderRequest, stream: boolean) => {
    if (!remoteModel) {
      return requestBody(request, stream)
    }
    if (
      request.reasoning !== undefined ||
      request.responseFormat?.type === "json" ||
      Object.keys(request.providerOptions ?? {}).length > 0 ||
      someIndex(request.tools ?? [], (tool) => tool.executionMode === "provider") ||
      someIndex(request.messages, (message) =>
        message.role === "assistant"
          ? Boolean(message.reasoning || message.reasoningDetails?.length)
          : Array.isArray(message.content) && someIndex(message.content, (part) => part.type !== "text"),
      )
    ) {
      throw new ProviderError(
        "OpenRouter Messages supports text and local tools only, without reasoning, structured output or provider options",
        "invalid_request",
        undefined,
        undefined,
        { origin: ORIGIN },
      )
    }
    return requestBody({ ...request, model: remoteModel }, stream)
  }
  const endpoint = (request?: ProviderRequest) =>
    endpointOf(
      config,
      ORIGIN,
      remoteModel ? OPENROUTER_URL : DEFAULT_BASE_URL,
      remoteModel ? { Authorization: `Bearer ${config.apiKey}` } : headersOf(config, request),
    )
  const getModels = async (filter?: string) => {
    const items = await listModels(endpoint())
    return filterModels(listedModels(items, "display_name"), filter)
  }
  return {
    name: NAME,
    specificationVersion: "1",
    generate: async (request) => {
      const sent = await postJson(endpoint(request), "/messages", bodyFor(request, false), request.signal)
      return responseOf(await readJson(sent), request.reasoning?.exclude === true)
    },
    stream: async (request) => {
      const sent = await postJson(endpoint(request), "/messages", bodyFor(request, true), request.signal)
      const body = bodyOf(sent, ORIGIN)
      const exclude = request.reasoning?.exclude === true
      return guardedStream((capture) => streamChunks(body, exclude, capture), sent.fail, request)
    },
    supportsModel: (modelId) => typeof modelId === "string" && /^claude-/iu.test(modelId),
    getIcon: () => ICON,
    getTools: () => ({ web_search: webSearch }),
    getModels,
    getModelsPage: async (query) => modelsPage(getModels, query),
    inspectRequest: async (request) => inspection(endpoint(request), "/messages", bodyFor(request, false)),
  }
}

// Keep the declared factory and its capability checks separate from the routed wire format.
export const openRouterMessages = (remoteModel: NonNullable<Route["remoteModel"]>) => (config: ProviderFactoryConfig) =>
  messagesProvider(config, remoteModel)

const anthropicProvider = (config: ProviderFactoryConfig) => messagesProvider(config)

export const anthropic: ProviderFactoryWithOptions<typeof options> = Object.assign(anthropicProvider, {
  providerOptions: options,
  configSlots: connectionSlots(
    { env: "ANTHROPIC_API_KEY", required: true, description: "Anthropic API key, sent in the x-api-key header." },
    {
      url: DEFAULT_BASE_URL,
      env: "ANTHROPIC_BASE_URL",
      description: "Base URL of the Anthropic API, without /messages.",
    },
  ),
})

identifyBuiltin(anthropic, NAME)
