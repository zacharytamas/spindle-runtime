import type { Message, ToolResult } from "@standardagents/spec"
import { Predicate } from "effect"
import type { ModelResponse } from "#runtime/execution/call.ts"
import { itemsOf } from "#runtime/execution/crossing-files.ts"
import { isDetail, projectDetail } from "#runtime/execution/llm-history.ts"
import { redactMetadata } from "#runtime/execution/messages.ts"
import { mapStrings } from "#runtime/execution/redact.ts"
import type { StopToolOutcome } from "#runtime/execution/step.ts"
import type { ToolCall } from "#runtime/execution/tools.ts"
import { projectAttachment } from "#runtime/execution/tools.ts"
import { roleOf } from "#runtime/execution/turn.ts"
import type { PromptSideValue } from "#runtime/execution/turn.ts"
import { parseJson } from "#runtime/store/json.ts"
import type { NewMessage } from "#runtime/store/model.ts"

const preview = (text: string) => (text.length > 200 ? `${text.slice(0, 200)}...` : text)

// Messages section 1 stores arguments as the JSON text of an object, so arguments that are not one are kept as the
// text of invalid_json.
const serialized = (call: Pick<ToolCall, "arguments" | "argumentsText">) =>
  JSON.stringify(call.arguments ?? { invalid_json: call.argumentsText })

// Review R7: a response's call reads the text it stored, so a later change to the provider's object reaches nothing.
export const argumentsOf = (call: ToolCall) => call.stored ?? serialized(call)

// A bound call's arguments, as the response stored them.
const storedArguments = (call: ToolCall) => {
  const parsed = parseJson(argumentsOf(call))
  return Predicate.isObject(parsed) ? parsed : undefined
}

// A call is run only when the provider named it and finished its arguments as one JSON object. Its arguments are
// serialized here, before any user code runs (review R7, N6).
const callProblemOf = (call: {
  readonly id: string
  readonly name: string
  readonly arguments: unknown
  readonly argumentsText: string
}) => {
  if (call.name === "") {
    return `The provider sent call ${call.id} without the name of a tool`
  }
  if (call.arguments === undefined) {
    return `The model sent arguments for ${call.name} that are not a valid JSON object, so the tool did not run. It sent: ${preview(call.argumentsText)}`
  }
  return undefined
}

export const responseCalls = (response: ModelResponse): ToolCall[] =>
  [...response.calls.values()].map((call) => ({
    id: call.id,
    name: call.name,
    arguments: call.arguments,
    argumentsText: call.argumentsText,
    stored: serialized(call),
    problem: callProblemOf(call),
  }))

// Messages section 1.3: reasoning details go back only to the model that produced them, so the message records
// which model definition and native model that was. A later model under the same prompt name gets none.
const reasoningSource = (turn: PromptSideValue) => ({
  definition: turn.model.qualifiedName,
  model: turn.model.value.model,
})

// The response is stored as the model returned it, so the stored arguments are what the model sent and what the
// next request shows. The tool gets them after its schema validates them, which may transform a value.
export const responseMessage = (
  turn: PromptSideValue,
  response: ModelResponse,
  calls: readonly ToolCall[],
): NewMessage => {
  const extra = Object.fromEntries(
    [...response.calls.values()].flatMap((call) =>
      call.extraContent === undefined ? [] : [[call.id, call.extraContent] as const],
    ),
  )
  return {
    role: roleOf(turn.side),
    content: response.content,
    tool_calls:
      calls.length === 0
        ? null
        : JSON.stringify(
            calls.map((call) => ({
              id: call.id,
              type: "function",
              function: { name: call.name, arguments: argumentsOf(call) },
            })),
          ),
    reasoning_content: response.reasoning,
    reasoning_details: response.reasoningDetails === undefined ? null : JSON.stringify(response.reasoningDetails),
    prompt: turn.prompt.qualifiedName,
    status: "completed",
    metadata: {
      ...(Object.keys(extra).length === 0 ? {} : { tool_call_extra: extra }),
      ...(response.reasoningDetails === undefined ? {} : { reasoning_source: reasoningSource(turn) }),
    },
  }
}

// Client API design note rule 36: what a provider attempt's draft starts as, so side B's draft has role user.
export const draftMessage = (turn: PromptSideValue) =>
  responseMessage(
    turn,
    {
      content: null,
      reasoning: null,
      reasoningDetails: undefined,
      calls: new Map(),
      images: new Set(),
      providerTools: 0,
      providerToolResults: [],
      finish: undefined,
    },
    [],
  )

// The observation is a display copy. Keep the envelope keys intact even when a secret
// is literally "arguments", and redact nested JSON after decoding its escapes.
export const observedMessage = (message: Message, redact: (text: string) => string): Message => {
  const redactJson = (text: string) => {
    const parsed = parseJson(text)
    return parsed === undefined ? redact(text) : JSON.stringify(mapStrings(parsed, redact, redact))
  }
  const copy = { ...message }
  const calls = message.tool_calls ? parseJson(message.tool_calls) : undefined
  if (Predicate.isNotNullish(message.content)) {
    copy.content = redact(message.content)
  }
  if (Predicate.isNotNullish(message.reasoning_content)) {
    copy.reasoning_content = redact(message.reasoning_content)
  }
  if (Predicate.isNotNullish(message.reasoning_details)) {
    const details = parseJson(message.reasoning_details)
    copy.reasoning_details = Array.isArray(details)
      ? JSON.stringify(
          details.map((detail) =>
            isDetail(detail) ? projectDetail(detail, redact) : mapStrings(detail, redact, redact),
          ),
        )
      : redactJson(message.reasoning_details)
  }
  if (message.metadata) {
    const { tool_call_extra, reasoning_source, ...metadata } = message.metadata
    copy.metadata = redactMetadata(metadata, redact, Predicate.isNotNullish(message.tool_status))
    if (tool_call_extra !== undefined) {
      const ids = new Set(
        Array.isArray(calls) ? calls.map((call) => (Predicate.isObject(call) ? call.id : undefined)) : [],
      )
      copy.metadata.tool_call_extra = Predicate.isObject(tool_call_extra)
        ? Object.fromEntries(
            Object.entries(tool_call_extra).map(([id, extra]) => [
              ids.has(id) ? id : redact(id),
              mapStrings(extra, redact, redact),
            ]),
          )
        : mapStrings(tool_call_extra, redact, redact)
    }
    if (reasoning_source !== undefined) {
      copy.metadata.reasoning_source =
        message.reasoning_details &&
        message.prompt &&
        Predicate.isObject(reasoning_source) &&
        typeof reasoning_source.definition === "string" &&
        typeof reasoning_source.model === "string"
          ? { definition: reasoning_source.definition, model: reasoning_source.model }
          : mapStrings(reasoning_source, redact, redact)
    }
  }
  if (message.attachments) {
    copy.attachments = message.attachments.flatMap((ref) => projectAttachment(ref, redact) ?? [])
  }
  if (message.tool_calls) {
    copy.tool_calls = Array.isArray(calls)
      ? JSON.stringify(
          calls.map((call) =>
            Predicate.isObject(call) &&
            typeof call.id === "string" &&
            call.type === "function" &&
            Predicate.isObject(call.function) &&
            typeof call.function.name === "string" &&
            typeof call.function.arguments === "string"
              ? {
                  id: call.id,
                  type: call.type,
                  function: { name: call.function.name, arguments: redactJson(call.function.arguments) },
                }
              : mapStrings(call, redact, redact),
          ),
        )
      : redact(message.tool_calls)
  }
  return copy
}

export const sessionUpdates = function* (turn: PromptSideValue, call: ToolCall) {
  if (call.problem || !turn.tools.has(call.name)) {
    return
  }
  const args = storedArguments(call)
  for (const key of ["sessionStatus", "sessionStop", "sessionFail"] as const) {
    const binding = turn.config[key]
    if (binding?.name !== call.name) {
      continue
    }
    const value = binding.messageProperty === undefined ? undefined : args?.[binding.messageProperty]
    const text = typeof value === "string" ? value : undefined
    yield { key, text, detail: text === undefined ? key : `${key} ${text}` }
  }
}

// Rule 5 and brief answer 8: a bound close's result and attachments. The stop rule's precedence picks the reason, and
// the first call bound to it gives the values, from the serialization the response stored (review R7). R1: every item
// is kept, paths, references and invalid items alike, for the settlement to resolve whole.
export const sessionResult = (
  turn: PromptSideValue,
  calls: readonly ToolCall[],
  reason: "session_stop" | "session_fail",
) => {
  const binding = turn.config[reason === "session_stop" ? "sessionStop" : "sessionFail"]
  const call = calls.find((call) => call.problem === undefined && call.name === binding?.name)
  const args = call && storedArguments(call)
  if (binding === undefined || args === undefined) {
    return {}
  }
  const result = binding.messageProperty === undefined ? undefined : args[binding.messageProperty]
  const attachments = binding.attachmentsProperty === undefined ? [] : itemsOf(args[binding.attachmentsProperty])
  return { ...(typeof result === "string" && { result }), ...(attachments.length > 0 && { attachments }) }
}

// The runtime reads the stop property from the result before redaction, and reports the value redacted.
export const stopToolOutcome = (
  turn: PromptSideValue,
  calls: readonly ToolCall[],
  results: readonly ToolResult[],
  redact: (text: string) => string,
) => {
  const index = calls.findIndex((call) => call.name === turn.config.stopTool)
  const call = calls[index]
  const result = results[index]
  if (call === undefined || result === undefined) {
    return undefined
  }
  const property = turn.config.stopToolResponseProperty
  const parsed = parseJson(result.result)
  let value: unknown = null
  if (property === undefined) {
    value = result.result ?? null
  } else if (Predicate.isObject(parsed) && Object.hasOwn(parsed, property)) {
    value = parsed[property]
  }
  let ambiguous = calls.findLastIndex((other) => other.name === call.name) !== index
  const screened = mapStrings(value, redact, redact, {
    onCollision: () => {
      ambiguous = true
    },
  })
  return {
    tool: call.name,
    callId: call.id,
    status: result.status,
    value: screened,
    ...(ambiguous && { ambiguous: true as const }),
  } satisfies StopToolOutcome
}
