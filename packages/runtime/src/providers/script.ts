import { ProviderError } from "@standardagents/spec"
import type {
  LLMProviderInterface,
  ProviderRequest,
  ProviderStreamChunk,
  ProviderToolCallPart,
} from "@standardagents/spec"
import { Schema } from "effect"
import { ProviderErrorCodeSchema, providerErrorCode } from "#runtime/providers/errors.ts"

const Call = Schema.Struct({
  id: Schema.optionalKey(Schema.String),
  name: Schema.String,
  arguments: Schema.Record(Schema.String, Schema.Unknown),
})

const Response = Schema.Struct({
  text: Schema.optionalKey(Schema.NullOr(Schema.String)),
  reasoning: Schema.optionalKey(Schema.String),
  toolCalls: Schema.optionalKey(Schema.Array(Call)),
  chunks: Schema.optionalKey(Schema.Array(Schema.Record(Schema.String, Schema.Unknown))),
  error: Schema.optionalKey(
    Schema.Struct({
      message: Schema.String,
      code: Schema.optionalKey(ProviderErrorCodeSchema),
      statusCode: Schema.optionalKey(Schema.Finite),
      retryAfter: Schema.optionalKey(Schema.Finite),
    }),
  ),
})

// A script lists the model's responses in order. With repeat, the last response answers every later request. A byModel
// list answers the requests whose model it names, so a parent and its children each keep their own order.
const Responses = { responses: Schema.Array(Response), repeat: Schema.optionalKey(Schema.Boolean) }
const ScriptSchema = Schema.Struct({
  ...Responses,
  byModel: Schema.optionalKey(Schema.Record(Schema.String, Schema.Struct(Responses))),
})
type Script = typeof ScriptSchema.Type
type List = Pick<Script, "responses" | "repeat">

export const decodeScript = Schema.decodeUnknownEffect(Schema.fromJsonString(ScriptSchema))

const usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 }

const failure = (message: string, code: string | undefined) =>
  new ProviderError(message, providerErrorCode(code), undefined, undefined, { origin: "provider:script" })

export const scriptedProvider = (script: Script): LLMProviderInterface => {
  const cursors = new Map<List, number>()
  let calls = 0
  const responseChunks = (model: string) => {
    const keyed =
      script.byModel !== undefined && Object.hasOwn(script.byModel, model) ? script.byModel[model] : undefined
    const list = keyed ?? script
    const index = cursors.get(list) ?? 0
    const response = list.responses[index] ?? (list.repeat === true ? list.responses.at(-1) : undefined)
    cursors.set(list, index + 1)
    if (response === undefined) {
      throw new ProviderError(
        `The script has no response left for request ${index + 1}${keyed ? ` of model ${model}` : ""}`,
        "invalid_request",
      )
    }
    if (response.error !== undefined) {
      throw new ProviderError(
        response.error.message,
        response.error.code ?? "unknown",
        response.error.statusCode,
        response.error.retryAfter,
        { origin: "provider:script" },
      )
    }
    if (response.chunks !== undefined) {
      return response.chunks as readonly ProviderStreamChunk[]
    }
    const chunks: ProviderStreamChunk[] = []
    if (response.reasoning !== undefined) {
      chunks.push({ type: "reasoning-delta", delta: response.reasoning })
    }
    if (typeof response.text === "string") {
      chunks.push({ type: "content-delta", delta: response.text })
    }
    for (const call of response.toolCalls ?? []) {
      calls += 1
      const id = call.id ?? `call_${calls}`
      chunks.push(
        { type: "tool-call-start", id, name: call.name },
        { type: "tool-call-delta", id, argumentsDelta: JSON.stringify(call.arguments) },
        { type: "tool-call-done", id, arguments: { ...call.arguments } },
      )
    }
    const finishReason = (response.toolCalls ?? []).length > 0 ? "tool_calls" : "stop"
    chunks.push({ type: "finish", finishReason, usage })
    return chunks
  }
  const nextChunks = (request: ProviderRequest) => {
    const chunks = responseChunks(request.model)
    if (!request.reasoning?.exclude) {
      return chunks
    }
    const visible: ProviderStreamChunk[] = []
    for (const chunk of chunks) {
      if (chunk.type === "finish") {
        const { reasoningDetails: _, ...finish } = chunk
        visible.push(finish)
      } else if (chunk.type !== "reasoning-delta" && chunk.type !== "reasoning-done") {
        visible.push(chunk)
      }
    }
    return visible
  }
  return {
    name: "script",
    specificationVersion: "1",
    stream: async (request) => {
      const chunks = nextChunks(request)
      return (async function* () {
        yield* chunks
      })()
    },
    generate: async (request) => {
      let content: string | null = null
      let reasoning: string | undefined
      let finish: Extract<ProviderStreamChunk, { type: "finish" }> | undefined
      const toolCalls = new Map<string, ProviderToolCallPart>()
      for (const chunk of nextChunks(request)) {
        if (chunk.type === "content-delta") {
          content = (content ?? "") + chunk.delta
        } else if (chunk.type === "reasoning-delta") {
          reasoning = (reasoning ?? "") + chunk.delta
        } else if (chunk.type === "tool-call-start") {
          toolCalls.set(chunk.id, { id: chunk.id, name: chunk.name, arguments: {} })
        } else if (chunk.type === "tool-call-done") {
          const call = toolCalls.get(chunk.id)
          if (call !== undefined) {
            call.arguments = chunk.arguments
          }
        } else if (chunk.type === "finish") {
          finish = chunk
        } else if (chunk.type === "error") {
          throw failure(chunk.error, chunk.code)
        }
      }
      if (finish === undefined) {
        throw failure("The script's response has no finish chunk", "server_error")
      }
      return {
        content,
        ...(reasoning === undefined ? {} : { reasoning }),
        ...(finish.reasoningDetails === undefined ? {} : { reasoningDetails: finish.reasoningDetails }),
        ...(toolCalls.size === 0 ? {} : { toolCalls: [...toolCalls.values()] }),
        finishReason: finish.finishReason,
        usage: finish.usage,
      }
    },
  }
}
