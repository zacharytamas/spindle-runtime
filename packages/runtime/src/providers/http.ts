import { ProviderError } from "@standardagents/spec"
import type {
  ErrorOrigin,
  FetchLike,
  ProviderConfigSlots,
  ProviderErrorCode,
  ProviderFactoryConfig,
  ProviderModelInfo,
  ProviderModelsPage,
  ProviderModelsQuery,
  ProviderStreamChunk,
} from "@standardagents/spec"
import { Predicate } from "effect"
import { Sse } from "effect/encoding"
import { isTimeout } from "#runtime/providers/errors.ts"
import { describeCause } from "#runtime/untrusted.ts"

export type Json = Record<string, unknown>

// The scheme of a data URL is case-insensitive. Its header is the text before the first comma, or all of it when there
// is no comma, and its payload is the text after that comma.
export const dataUrl = (text: string): { readonly header: string; readonly payload?: string } | undefined => {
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

export const optional = (key: string, value: unknown) => (typeof value === "string" ? { [key]: value } : {})

export const defined = (key: string, value: unknown) => (value === undefined ? {} : { [key]: value })

export const numeric = (key: string, value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? { [key]: value } : {}

// The slots every built-in provider reads: its key, its endpoint, and its deadline.
export const connectionSlots = (
  key: { readonly env: string; readonly required: boolean; readonly description: string },
  base: { readonly url: string; readonly env: string; readonly description: string },
): ProviderConfigSlots => ({
  apiKey: { type: "secret", required: key.required, defaultEnv: key.env, description: key.description },
  baseUrl: { type: "url", required: false, default: base.url, defaultEnv: base.env, description: base.description },
  timeout: { type: "number", required: false, description: "Request timeout in milliseconds." },
})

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
  if (status === 400 || status === 404 || status === 413 || status === 422) {
    return "invalid_request"
  }
  if (status >= 500) {
    return "server_error"
  }
  return "unknown"
}

const DELAY_SECONDS = /^(?:\d+|\d*\.\d+)$/u
const HTTP_DATE = /^[A-Za-z]+, (?:\d{2} [A-Za-z]{3} \d{4}|\d{2}-[A-Za-z]{3}-\d{2}) \d{2}:\d{2}:\d{2} GMT$/iu
const ASCTIME = /^[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/u

const retryAfterSeconds = (response: Response): number | undefined => {
  const header = response.headers.get("retry-after")
  if (header === null) {
    return undefined
  }
  if (DELAY_SECONDS.test(header)) {
    const seconds = Number(header)
    return Number.isFinite(seconds) ? seconds : undefined
  }
  // Date.parse accepts unrelated strings such as "wait 5" and treats an asctime date as local time.
  const asctime = ASCTIME.test(header)
  if (!asctime && !HTTP_DATE.test(header)) {
    return undefined
  }
  const date = Date.parse(asctime ? `${header} GMT` : header)
  return Number.isNaN(date) ? undefined : Math.max(0, (date - Date.now()) / 1000)
}

const httpError = async (response: Response, origin: ErrorOrigin): Promise<ProviderError> => {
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
    { origin },
  )
}

const transportError = (cause: unknown, timedOut: boolean, origin: ErrorOrigin): ProviderError => {
  if (cause instanceof ProviderError) {
    return cause
  }
  if (timedOut) {
    return new ProviderError("The request to the endpoint timed out", "timeout", undefined, undefined, {
      cause,
      origin,
    })
  }
  return new ProviderError(
    `The request to the endpoint failed: ${describeCause(cause)}`,
    "unknown",
    undefined,
    undefined,
    { cause, origin },
  )
}

export interface Endpoint {
  readonly baseUrl: string
  readonly origin: ErrorOrigin
  readonly fetch: FetchLike
  readonly timeout: number | undefined
  readonly headers: Record<string, string>
}

export const endpointOf = (
  config: ProviderFactoryConfig,
  origin: ErrorOrigin,
  defaultBaseUrl: string,
  headers: Record<string, string>,
): Endpoint => ({
  baseUrl: (typeof config.baseUrl === "string" ? config.baseUrl : defaultBaseUrl).replace(/\/+$/u, ""),
  origin,
  fetch: config.fetch ?? ((input, init) => fetch(input, init)),
  timeout: typeof config.timeout === "number" ? config.timeout : undefined,
  headers,
})

export interface Sent {
  readonly response: Response
  readonly fail: (cause: unknown) => ProviderError
}

export const mergeHeaders = (...layers: readonly (Record<string, string> | undefined)[]): Record<string, string> => {
  const entries = new Map<string, readonly [string, string]>()
  for (const layer of layers) {
    if (layer === undefined) {
      continue
    }
    for (const [name, value] of Object.entries(layer)) {
      entries.set(name.toLowerCase(), [name, value])
    }
  }
  return Object.fromEntries(entries.values())
}

// The timeout covers the body too, so a failure while reading it is classified like a failed send. A timeout that
// the transport raises counts too, and a cancelled request never does.
const send = async (
  endpoint: Endpoint,
  path: string,
  init: { readonly method: "GET" | "POST"; readonly body?: string },
  signal: AbortSignal | undefined,
): Promise<Sent> => {
  const timeout = endpoint.timeout === undefined ? undefined : AbortSignal.timeout(endpoint.timeout)
  const signals = [signal, timeout].filter((item) => item !== undefined)
  const combined = signals.length === 0 ? undefined : AbortSignal.any(signals)
  const fail = (cause: unknown) =>
    transportError(cause, signal?.aborted !== true && (timeout?.aborted === true || isTimeout(cause)), endpoint.origin)
  const headers =
    init.body === undefined ? endpoint.headers : mergeHeaders(endpoint.headers, { "content-type": "application/json" })
  try {
    const response = await endpoint.fetch(`${endpoint.baseUrl}${path}`, {
      method: init.method,
      headers,
      ...(init.body === undefined ? {} : { body: init.body }),
      ...(combined === undefined ? {} : { signal: combined }),
    })
    if (!response.ok) {
      throw await httpError(response, endpoint.origin)
    }
    return { response, fail }
  } catch (error) {
    throw fail(error)
  }
}

export const postJson = (endpoint: Endpoint, path: string, body: Json, signal: AbortSignal | undefined) =>
  send(endpoint, path, { method: "POST", body: JSON.stringify(body) }, signal)

export const readJson = async ({ response, fail }: Sent): Promise<unknown> => {
  try {
    return (await response.json()) as unknown
  } catch (error) {
    throw fail(error)
  }
}

export const getJson = async (endpoint: Endpoint, path: string, signal?: AbortSignal): Promise<unknown> =>
  readJson(await send(endpoint, path, { method: "GET" }, signal))

export const bodyOf = (sent: Sent, origin: ErrorOrigin): ReadableStream<Uint8Array> => {
  if (sent.response.body === null) {
    throw new ProviderError("The endpoint sent no response body", "server_error", sent.response.status, undefined, {
      origin,
    })
  }
  return sent.response.body
}

// Infrastructure Providers, response metadata: the ID of a streamed response is known only once the stream has carried
// it, so it is kept beside the returned iterable and its finish chunk instead of on the shared provider instance.
const responseIds = new WeakMap<object, string>()

const attachStreamResponseId = (target: object, responseId: string) => {
  responseIds.set(target, responseId)
}

export const readStreamResponseId = (target: object): string | undefined => responseIds.get(target)

// Runs a provider's chunk generator, rethrows its failures as provider errors, and records the first response ID the
// generator reports on the returned iterable, its finish chunk, and any per-attempt request/signal carrier.
export const guardedStream = (
  produce: (capture: (responseId: string) => void) => AsyncIterable<ProviderStreamChunk>,
  fail: (cause: unknown) => ProviderError,
  carrier?: object,
): AsyncIterable<ProviderStreamChunk> => {
  let responseId: string | undefined
  const signal =
    carrier !== undefined && "signal" in carrier && Predicate.isObject(carrier.signal) ? carrier.signal : undefined
  const capture = (id: string) => {
    if (responseId === undefined && id !== "") {
      responseId = id
      attachStreamResponseId(iterable, id)
      if (carrier !== undefined) {
        attachStreamResponseId(carrier, id)
      }
      if (signal !== undefined) {
        attachStreamResponseId(signal, id)
      }
    }
  }
  const iterable = (async function* () {
    try {
      for await (const chunk of produce(capture)) {
        if (chunk.type === "finish" && responseId !== undefined) {
          attachStreamResponseId(chunk, responseId)
        }
        yield chunk
      }
    } catch (error) {
      throw fail(error)
    }
  })()
  return iterable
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

export interface DataEvent {
  readonly id?: string
  readonly data: string
}

const withId = (id: string | undefined, data: string): DataEvent => (id === undefined ? { data } : { id, data })

// The id field sets the stream's last event ID, which stays until another id field changes it.
const lastEventId = (line: string, id: string | undefined) => {
  const field = line.startsWith("id:") ? line.slice(3).replace(/^ /u, "") : undefined
  return field === undefined || field.includes("\0") ? id : field
}

// An empty field with nothing buffered would only start an event that holds no data.
const joined = (pending: string | undefined, data: string) => {
  if (pending !== undefined) {
    return `${pending}\n${data}`
  }
  return data === "" ? undefined : data
}

// Data that is complete JSON is delivered at once, because some endpoints send no blank line between events and an
// event must not wait for the one after it. Data that is not complete yet is joined to the next data line with a
// newline, as the event-stream standard says, until it is complete or a blank line, the sentinel, or the end of
// the stream delivers what there is. Nothing past the sentinel is read.
// The data of each data line, or undefined for the blank line that ends an event, with the last event ID.
const dataLines = async function* (
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<{ readonly id: string | undefined; readonly data: string | undefined }> {
  let id: string | undefined
  for await (const line of eventLines(body)) {
    id = lastEventId(line, id)
    if (line === "") {
      yield { id, data: undefined }
    } else if (line.startsWith("data:")) {
      yield { id, data: line.slice(5).trimStart() }
    }
  }
  yield { id, data: undefined }
}

export const jsonDataEvents = async function* (
  body: ReadableStream<Uint8Array>,
  onEndId?: (id: string | undefined) => void,
): AsyncGenerator<DataEvent> {
  let pending: string | undefined
  let id: string | undefined
  let sawEventData = false
  const finishEvent = (eventId: string | undefined) => {
    if (sawEventData) {
      onEndId?.(eventId)
      sawEventData = false
    }
  }
  for await (const line of dataLines(body)) {
    const previousId = id
    const { data } = line
    id = line.id
    if (data === undefined || data === "[DONE]") {
      if (pending !== undefined) {
        yield withId(id, pending)
        sawEventData = true
      }
      pending = undefined
      finishEvent(id)
      if (data === "[DONE]") {
        return
      }
      continue
    }
    // Complete JSON events without blank-line separators end when the next JSON data line begins, so commit the
    // previous event's ID before advancing into the next event.
    if (pending === undefined && sawEventData) {
      finishEvent(previousId)
    }
    pending = joined(pending, data)
    if (pending !== undefined && isJson(pending)) {
      yield withId(id, pending)
      pending = undefined
      sawEventData = true
    }
  }
  if (pending !== undefined) {
    yield withId(id, pending)
    sawEventData = true
  }
  finishEvent(id)
}

const DEFAULT_MAX_SSE_EVENT_SIZE = 10 * 1024 * 1024
const UTF8_BOM = "\uFEFF"

const sseSizeError = (maxEventSize: number) =>
  new ProviderError(
    `The endpoint sent an unreadable event stream: SSE event exceeded the maximum size of ${maxEventSize}`,
    "server_error",
  )

// Sse.makeParser enforces maxEventSize only on pending text at the end of feed(), so a chunk containing a full
// oversized event bypasses it. Tracking wire characters across chunks enforces the same cap regardless of chunking.
const sseEventSizeGuard = (maxEventSize: number) => {
  let firstChunk = true
  let eventSize = 0
  let lineLength = 0
  let discardTrailingLf = false

  return (raw: string) => {
    const text = firstChunk && raw.startsWith(UTF8_BOM) ? raw.slice(UTF8_BOM.length) : raw
    if (text.length === 0) {
      return
    }
    firstChunk = false
    let pos = 0
    while (pos < text.length) {
      if (discardTrailingLf) {
        discardTrailingLf = false
        if (text.codePointAt(pos) === 10) {
          pos += 1
          continue
        }
      }
      let end = pos
      while (end < text.length && text.codePointAt(end) !== 10 && text.codePointAt(end) !== 13) {
        end += 1
      }
      const segment = end - pos
      lineLength += segment
      eventSize += segment
      if (eventSize > maxEventSize) {
        throw sseSizeError(maxEventSize)
      }
      if (end === text.length) {
        break
      }
      if (lineLength === 0) {
        eventSize = 0
      } else {
        lineLength = 0
      }
      discardTrailingLf = text.codePointAt(end) === 13
      pos = end + 1
    }
  }
}

// Typed event streams dispatch on blank lines. At the end of the body a pending event is delivered as if a blank line
// had followed it, so an error frame that closes the stream is not lost. An event over the size cap is retryable.
export const sseEvents = async function* (
  body: ReadableStream<Uint8Array>,
  maxEventSize = DEFAULT_MAX_SSE_EVENT_SIZE,
): AsyncGenerator<Sse.Event> {
  const queue: Sse.Event[] = []
  const guardSize = sseEventSizeGuard(maxEventSize)
  const parser = Sse.makeParser(
    (event) => {
      if (event._tag === "Event") {
        queue.push(event)
      }
    },
    { maxEventSize },
  )
  const take = (text: string) => {
    guardSize(text)
    const error = parser.feed(text)
    if (error !== undefined) {
      throw new ProviderError(`The endpoint sent an unreadable event stream: ${error.message}`, "server_error")
    }
    return queue.splice(0)
  }
  const decoder = new TextDecoder()
  for await (const bytes of body) {
    yield* take(decoder.decode(bytes, { stream: true }))
  }
  yield* take(`${decoder.decode()}\n\n`)
}

const AUTH_HEADER =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key)$|(?:^|[-_])(?:api[-_]?key|auth|authorization|token|secret|cookie|session|credential|password|bearer)(?:$|[-_])/iu

export const stripAuthHeaders = (headers: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(headers).filter(([name]) => !AUTH_HEADER.test(name)))

const INSPECT_KEEP = 48

const abbreviate = (payload: string) => `${payload.slice(0, INSPECT_KEEP)}...[${payload.length} characters]`

const abbreviateDataUrl = (text: string): string => {
  const url = dataUrl(text)
  if (url?.payload === undefined) {
    return text
  }
  return url.payload.length > INSPECT_KEEP && /;base64$/iu.test(url.header)
    ? `${url.header},${abbreviate(url.payload)}`
    : text
}

// Request inspection shows the shape of inline data, not the data: a base64 data URL or a base64 media source object
// keeps only its start and its length, while plain text messages stay intact.
const truncateBase64ForInspect = <A>(value: A): A => {
  const walk = (item: unknown, ancestors: Set<object>): unknown => {
    if (typeof item === "string") {
      return abbreviateDataUrl(item)
    }
    if (typeof item !== "object" || item === null || ancestors.has(item)) {
      return item
    }
    ancestors.add(item)
    if (Array.isArray(item)) {
      const next = item.map((member) => walk(member, ancestors))
      ancestors.delete(item)
      return next
    }
    const base64Source = Predicate.isObject(item) && item.type === "base64" && typeof item.data === "string"
    const copy = Object.fromEntries(
      Object.entries(item).map(([key, member]) => [
        key,
        base64Source && key === "data" && typeof member === "string" && member.length > INSPECT_KEEP
          ? abbreviate(member)
          : walk(member, ancestors),
      ]),
    )
    ancestors.delete(item)
    return copy
  }
  return walk(value, new Set()) as A
}

export const inspection = (endpoint: Endpoint, path: string, body: Json) => ({
  body: truncateBase64ForInspect(body),
  messagesPath: "messages",
  metadata: {
    endpoint: `${endpoint.baseUrl}${path}`,
    headers: stripAuthHeaders(mergeHeaders(endpoint.headers, { "content-type": "application/json" })),
  },
})

export const svgToDataUri = (svg: string) => `data:image/svg+xml,${encodeURIComponent(svg)}`

export const filterModels = (models: readonly ProviderModelInfo[], filter?: string): ProviderModelInfo[] => {
  const needle = filter?.trim().toLowerCase() ?? ""
  return needle === ""
    ? [...models]
    : models.filter((model) => model.id.toLowerCase().includes(needle) || model.name.toLowerCase().includes(needle))
}

// Pages are numbered from 1. Without perPage, the first page holds every model.
const paginateModels = (models: readonly ProviderModelInfo[], query: ProviderModelsQuery = {}): ProviderModelsPage => {
  const page = query.page !== undefined && query.page >= 1 ? Math.trunc(query.page) : 1
  const perPage =
    query.perPage !== undefined && query.perPage >= 1 ? Math.trunc(query.perPage) : Math.max(models.length, 1)
  const start = (page - 1) * perPage
  return { models: models.slice(start, start + perPage), hasNextPage: start + perPage < models.length }
}

export const modelsPage = async (
  getModels: (filter?: string) => Promise<ProviderModelInfo[]>,
  query?: ProviderModelsQuery,
): Promise<ProviderModelsPage> => paginateModels(await getModels(query?.search), query)

export const listOf = (body: unknown): unknown[] =>
  Predicate.isObject(body) && Array.isArray(body.data) ? body.data : []

// A listed model is named by nameKey, or by its ID when that field is missing.
export const listedModels = (items: readonly unknown[], nameKey: string): ProviderModelInfo[] =>
  items.flatMap((item) =>
    Predicate.isObject(item) && typeof item.id === "string"
      ? [{ id: item.id, name: typeof item[nameKey] === "string" ? item[nameKey] : item.id }]
      : [],
  )

export const incompleteStream = (origin: ErrorOrigin) =>
  new ProviderError(
    "The endpoint ended the stream before it finished the response",
    "server_error",
    undefined,
    undefined,
    {
      origin,
    },
  )

// The done chunks of the parts that streamed, then the finish chunk.
export const closingChunks = function* (
  state: { readonly sawReasoning: boolean; readonly sawContent: boolean },
  done: Iterable<ProviderStreamChunk>,
  finish: Extract<ProviderStreamChunk, { type: "finish" }>,
): Generator<ProviderStreamChunk> {
  if (state.sawReasoning) {
    yield { type: "reasoning-done" }
  }
  if (state.sawContent) {
    yield { type: "content-done" }
  }
  yield* done
  yield finish
}
