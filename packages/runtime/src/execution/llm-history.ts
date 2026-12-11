import type {
  ContentPart,
  ImagePart,
  ImageUrlPart,
  ProviderMessage,
  ProviderReasoningDetail,
  ProviderToolCallPart,
  ProviderToolMessage,
  ProviderToolResultContent,
  TextPart,
} from "@standardagents/spec"
import { Function, Predicate, Schema } from "effect"
import { carryAttachmentPart } from "#runtime/execution/request-provenance.ts"
import { parsedDataUrl } from "#runtime/providers/openai-compatible.ts"
import { parseJson, toJson } from "#runtime/store/json.ts"

const string = Schema.String
const optionalString = Schema.optional(string)
const detailSchema = Schema.optional(Schema.Literals(["auto", "low", "high"]))
const parts = Schema.Union([
  Schema.Struct({ type: Schema.Literal("text"), text: string }),
  Schema.Struct({ type: Schema.Literal("image"), data: string, mediaType: string, detail: detailSchema }),
  Schema.Struct({ type: Schema.Literal("image_url"), image_url: Schema.Struct({ url: string, detail: detailSchema }) }),
  Schema.Struct({ type: Schema.Literal("file"), data: string, mediaType: string, filename: optionalString }),
])
const isPart = Schema.is(parts)
export const isDetail = Schema.is(
  Schema.Struct({
    type: Schema.Literals(["text", "summary", "encrypted"]),
    id: optionalString,
    text: optionalString,
    data: optionalString,
    format: optionalString,
  }),
)
const unchanged = (text: string) => text

// Rule 31: a secret is never searched for in encoded bytes, so a data URL keeps its payload and has the rest redacted.
// The URL is read as a URL parser reads it, and is sent in that form.
const redactDataUrl = (text: string, redact: (text: string) => string) => {
  const url = parsedDataUrl(text)
  if (url === undefined) {
    return undefined
  }
  if (url.payload === undefined) {
    return redact(url.fragment === undefined ? url.header : `${url.header}#${url.fragment}`)
  }
  const fragment = url.fragment === undefined ? "" : `#${redact(url.fragment)}`
  return `${redact(url.header)},${url.payload}${fragment}`
}

export function projectPart<P extends ContentPart>(part: P, redact?: (text: string) => string): P
export function projectPart(part: ContentPart, redact = unchanged): ContentPart {
  const { type } = part
  if (type === "text") {
    return { type, text: redact(part.text) }
  }
  if (type === "image_url") {
    const { url, detail } = part.image_url
    return carryAttachmentPart(part, {
      type,
      image_url: { url: redactDataUrl(url, redact) ?? redact(url), ...(detail !== undefined && { detail }) },
    })
  }
  const mediaType = redact(part.mediaType)
  const data = redactDataUrl(part.data, redact) ?? part.data
  if (type === "image") {
    return carryAttachmentPart(part, {
      type,
      data,
      mediaType,
      ...(part.detail !== undefined && { detail: part.detail }),
    })
  }
  return { type, data, mediaType, ...(part.filename !== undefined && { filename: redact(part.filename) }) }
}

export const projectDetail = (
  { type, text, data, id, format }: ProviderReasoningDetail,
  redact = unchanged,
): ProviderReasoningDetail => ({
  type,
  ...(text !== undefined && { text: redact(text) }),
  ...(data !== undefined && { data }),
  ...(id !== undefined && { id }),
  ...(format !== undefined && { format }),
})

const projectContent = <P extends ContentPart>(content: string | P[]) =>
  typeof content === "string" ? content : content.map((part) => projectPart(part))

// An error envelope holds only text, so an error result may hold images but no file part.
type ErrorPart = TextPart | ImagePart | ImageUrlPart

// Rule 29: inside assembly an error result with images holds its error text and its images as parts until the lift moves
// the images out, so no hook and no provider sees a field outside the package's types.
export interface ErrorParts {
  readonly type: "error"
  readonly parts: readonly ErrorPart[]
}
export type AssembledMessage =
  | Exclude<ProviderMessage, ProviderToolMessage>
  | (Omit<ProviderToolMessage, "content"> & { readonly content: ProviderToolResultContent | ErrorParts })

export const errorContent = (content: string | readonly ErrorPart[]) =>
  typeof content === "string" ? { type: "error" as const, error: content } : { type: "error" as const, parts: content }

const contentSchema = Schema.Union([
  string,
  Schema.mutable(Schema.Array(Schema.declare((u): u is ContentPart => isPart(u)))),
])
const errorParts = Schema.mutable(Schema.Array(Schema.declare((u): u is ErrorPart => isPart(u) && u.type !== "file")))
const jsonRecord = Schema.declare(
  (u): u is Record<string, unknown> => Predicate.isObject(u) && typeof toJson(u) === "string",
)
const objectText = Schema.declare((u): u is string => typeof u === "string" && Predicate.isObject(parseJson(u)))
const callSchema = Schema.Struct({
  id: string,
  function: Schema.Struct({ name: string, arguments: Schema.Union([objectText, jsonRecord]) }),
  extra_content: Schema.optional(jsonRecord),
})
const tool = { role: Schema.Literal("tool"), tool_call_id: string, name: optionalString }
const messageSchema = Schema.Union([
  Schema.Struct({ role: Schema.Literal("system"), content: string }),
  Schema.Struct({ role: Schema.Literal("user"), content: contentSchema }),
  Schema.Struct({
    role: Schema.Literal("assistant"),
    content: Schema.optional(Schema.NullOr(string)),
    tool_calls: Schema.optional(Schema.Array(callSchema)),
    reasoning_content: optionalString,
    reasoning_details: Schema.optional(
      Schema.mutable(Schema.Array(Schema.declare((u): u is ProviderReasoningDetail => isDetail(u)))),
    ),
  }),
  Schema.Struct({ ...tool, tool_status: Schema.Literal("error"), content: Schema.Union([string, errorParts]) }),
  Schema.Struct({ ...tool, tool_status: Schema.optional(Schema.Literal("success")), content: contentSchema }),
])
export type RequestMessage = typeof messageSchema.Type
export const isRequestHistory = Schema.is(Schema.mutable(Schema.Array(messageSchema)))

// Hooks section 3.3 hands prefilter_llm_history the history in chat completion format, the shape of LLMMessage.
// A tool error keeps its kind in tool_status, the field a stored tool message uses for it, and an error with images
// gives its error as the first text part.
export const toLLMMessage = (message: AssembledMessage): RequestMessage => {
  switch (message.role) {
    case "system": {
      return { role: "system", content: message.content }
    }
    case "user": {
      return { role: message.role, content: message.content }
    }
    case "assistant": {
      return {
        role: "assistant",
        content: message.content ?? null,
        ...(message.toolCalls === undefined
          ? {}
          : {
              tool_calls: message.toolCalls.map((call) => ({
                id: call.id,
                type: "function",
                function: { name: call.name, arguments: JSON.stringify(call.arguments) },
                ...(call.extraContent === undefined ? {} : { extra_content: call.extraContent }),
              })),
            }),
        ...(Predicate.isNullish(message.reasoning) ? {} : { reasoning_content: message.reasoning }),
        ...(message.reasoningDetails === undefined ? {} : { reasoning_details: message.reasoningDetails }),
      }
    }
    case "tool": {
      const { content } = message
      const link = { tool_call_id: message.toolCallId, name: message.toolName }
      if (typeof content === "string" || Array.isArray(content)) {
        return { role: "tool", ...link, content }
      }
      if (content.type === "text") {
        return { role: "tool", ...link, content: content.text }
      }
      return {
        role: "tool",
        ...link,
        content: "parts" in content ? [...content.parts] : content.error,
        tool_status: "error",
      }
    }
    default: {
      return Function.absurd(message)
    }
  }
}

const callFrom = (entry: typeof callSchema.Type): ProviderToolCallPart => ({
  id: entry.id,
  name: entry.function.name,
  arguments:
    typeof entry.function.arguments === "string" ? JSON.parse(entry.function.arguments) : entry.function.arguments,
  ...(entry.extra_content === undefined ? {} : { extraContent: entry.extra_content }),
})

export const fromLLMMessage = (message: RequestMessage): AssembledMessage => {
  switch (message.role) {
    case "system": {
      return { role: "system", content: message.content }
    }
    case "user": {
      return { role: "user", content: projectContent(message.content) }
    }
    case "assistant": {
      return {
        role: "assistant",
        content: message.content ?? null,
        ...(Array.isArray(message.tool_calls) ? { toolCalls: message.tool_calls.map(callFrom) } : {}),
        ...(message.reasoning_content === undefined ? {} : { reasoning: message.reasoning_content }),
        ...(Array.isArray(message.reasoning_details)
          ? { reasoningDetails: message.reasoning_details.map((d) => projectDetail(d)) }
          : {}),
      }
    }
    default: {
      return {
        role: "tool",
        toolCallId: message.tool_call_id,
        toolName: message.name ?? "",
        content:
          message.tool_status === "error"
            ? errorContent(projectContent(message.content))
            : projectContent(message.content),
      }
    }
  }
}
