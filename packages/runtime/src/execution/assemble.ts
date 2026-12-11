import type {
  AttachmentRef,
  ContentPart,
  FilePart,
  ImagePart,
  ImageUrlPart,
  Message,
  PromptDefinition,
  ProviderAssistantMessage,
  ProviderMessage,
  ProviderRequest,
  ProviderTool,
  ProviderToolCallPart,
  ProviderToolResultContent,
  TextPart,
} from "@standardagents/spec"
import { Context, Effect, Equal, Function, Predicate, Result, Scheduler } from "effect"
import { Base64 } from "effect/encoding"
import { ZodObject, ZodPipe, ZodUnion } from "zod"
import { lookupEnv } from "#runtime/execution/env.ts"
import type { EnvScope, Secrets } from "#runtime/execution/env.ts"
import { copyMessage } from "#runtime/execution/history.ts"
import type { History } from "#runtime/execution/history.ts"
import { countHooks, selectPosition, transformHooks } from "#runtime/execution/hooks.ts"
import type { HookScope } from "#runtime/execution/hooks.ts"
import {
  errorContent,
  fromLLMMessage,
  isDetail,
  projectDetail,
  projectPart,
  toLLMMessage,
} from "#runtime/execution/llm-history.ts"
import type { AssembledMessage, ErrorParts } from "#runtime/execution/llm-history.ts"
import { isPlain, mapStrings, redactor, sanitize } from "#runtime/execution/redact.ts"
import { bornImmediate, lifecycleDefinitions, sideASchema } from "#runtime/execution/relationships.ts"
import {
  carryDetailSource,
  carryLiftedLabel,
  carryLiftedMessage,
  carryFromLLM,
  imageCapable,
  markAttachmentPart,
  markLiftedLabel,
  markLiftedMessage,
  noteReasoningSource,
  tagLLMMessage,
} from "#runtime/execution/request-provenance.ts"
import { refreshTransferred, refuseTransferred } from "#runtime/execution/scoped-env.ts"
import { appendAmbientSkills } from "#runtime/execution/skills.ts"
import type { SideScope, ThreadScope } from "#runtime/execution/step.ts"
import { assignedAgent, lookup, roleOf, SetupError } from "#runtime/execution/turn.ts"
import type { DeclaredTurn, Loaded, PromptSideValue, Side } from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import { toFilePath } from "#runtime/store/file-path.ts"
import { FileStore, requestImageBytes, slotKey } from "#runtime/store/FileStore.ts"
import type { ImageSlot, StoredImage } from "#runtime/store/FileStore.ts"
import { parseJson, toJson } from "#runtime/store/json.ts"
import type { Thread } from "#runtime/store/model.ts"
import { someIndex } from "#runtime/untrusted.ts"

export const promptScope = (turn: Pick<DeclaredTurn, "agent" | "entryEnv" | "prompt">): EnvScope => ({
  agent: turn.agent.value.env,
  toolEntry: turn.entryEnv,
  prompt: turn.prompt.value.env,
})

export const validatedArguments = Effect.fnUntraced(function* (
  prompt: Loaded<PromptDefinition>,
  args: Readonly<Record<string, unknown>>,
  // Design note rule C42: how a caller registers the schema's promise as a callback of its execution.
  call: <A>(parse: () => Promise<A>) => Promise<A> = (parse) => parse(),
) {
  const schema = prompt.value.requiredSchema
  if (!schema) {
    return undefined
  }
  const invalid = () =>
    new SetupError({ message: `Arguments for prompt ${prompt.qualifiedName} do not match its requiredSchema` })
  const parse = () => schema.safeParseAsync(structuredClone(args))
  const result = yield* Effect.tryPromise({ try: () => call(parse), catch: invalid })
  if (!result.success) {
    return yield* invalid()
  }
  return yield* Effect.try({
    try: () => {
      const output: unknown = result.data
      if (!Predicate.isObject(output) || Array.isArray(output) || !isPlain(output)) {
        throw invalid()
      }
      return Object.fromEntries(Object.entries(output))
    },
    catch: invalid,
  })
})

const creationSchema = (agentId: string) =>
  Effect.flatMap(assignedAgent(agentId), (agent) => (agent === undefined ? Effect.undefined : sideASchema(agent)))

// Design note rule 30: a child renders its creation arguments on every side, over the validated invocation arguments, or
// over the stored ones where the prompt declares no schema. A root renders as it always has.
const renderArguments = Effect.fnUntraced(function* (
  prompt: Loaded<PromptDefinition>,
  thread: Pick<Thread, "id" | "parentId" | "agentId" | "arguments" | "creationArguments">,
) {
  if (thread.creationArguments === null) {
    return yield* validatedArguments(prompt, thread.arguments)
  }
  // The create stored side A's schema output, which is not that schema's input, so side A does not parse it again.
  // Every other schema, side B's, a later handoff's, or one an immediate birth never ran, validates the invocation
  // arguments (rule 29).
  const schema = prompt.value.requiredSchema
  if (
    schema !== undefined &&
    JSON.stringify(thread.arguments) === JSON.stringify(thread.creationArguments) &&
    schema === (yield* creationSchema(thread.agentId)) &&
    !(yield* bornImmediate(thread))
  ) {
    return thread.creationArguments
  }
  const validated = yield* validatedArguments(prompt, thread.arguments)
  return { ...(prompt.value.requiredSchema ? validated : thread.arguments), ...thread.creationArguments }
})

const declaresArgument = (schema: unknown, property: string): boolean => {
  if (schema instanceof ZodObject) {
    return Object.hasOwn(schema.shape, property)
  }
  if (schema instanceof ZodPipe) {
    return declaresArgument(schema.out, property)
  }
  return schema instanceof ZodUnion && someIndex(schema.options, (branch) => declaresArgument(branch, property))
}

export const renderSystemPrompt = Effect.fn("renderSystemPrompt")(function* (
  turn: PromptSideValue,
  secrets: Secrets,
  validated: Readonly<Record<string, unknown>> | undefined,
  used?: Set<string>,
) {
  const root = turn.prompt
  const variables = root.value.variables ?? []
  const scope = promptScope(turn)
  for (const variable of variables) {
    if (variable.required && (yield* lookupEnv(scope, variable.name, secrets)) === undefined) {
      return yield* new SetupError({
        message: `Prompt ${root.qualifiedName} requires variable ${variable.name}, which has no value`,
      })
    }
  }
  const renderVariablePart = Effect.fnUntraced(function* (property: string) {
    const variable = variables.find((candidate) => candidate.name === property)
    if (secrets.names.has(property)) {
      return yield* new SetupError({
        message: `Prompt ${root.qualifiedName} interpolates variable ${property}, which a declaration or the provider config marks secret. A system prompt never holds a secret.`,
      })
    }
    yield* refuseTransferred(root.qualifiedName, property, secrets, used)
    if (validated && Object.hasOwn(validated, property)) {
      const value = validated[property]
      if (value !== undefined) {
        const encoded =
          typeof value === "string"
            ? value
            : yield* Effect.try({
                try: () => {
                  const serialized = JSON.stringify(value)
                  if (serialized === undefined) {
                    throw new TypeError("not JSON")
                  }
                  return serialized
                },
                catch: () =>
                  new SetupError({
                    message: `Argument ${property} for prompt ${root.qualifiedName} is not JSON`,
                  }),
              })
        return sanitize(redactor(secrets.values)(encoded))
      }
      if (!variable) {
        return ""
      }
    }
    if (validated && !variable && declaresArgument(root.value.requiredSchema, property)) {
      return ""
    }
    if (variable === undefined || variable.type !== "text") {
      return yield* new SetupError({
        message: `Prompt ${root.qualifiedName} interpolates ${property}, which it does not declare as a text variable. A system prompt holds only declared text variables, never a secret.`,
      })
    }
    const found = yield* lookupEnv(scope, property, secrets)
    if (found?.fromInstance === true) {
      return yield* new SetupError({
        message: `Prompt ${root.qualifiedName} interpolates variable ${property}, whose value comes from the runtime instance environment. Spindle treats every instance value as secret, and a system prompt never holds a secret.`,
      })
    }
    if (found?.secret) {
      return yield* new SetupError({
        message: `Prompt ${root.qualifiedName} interpolates secret thread variable ${property}`,
      })
    }
    return found?.value ?? ""
  })
  const render = (
    prompt: Loaded<PromptDefinition>,
    trail: readonly Definition[],
  ): Effect.Effect<
    string,
    SetupError | Effect.Error<ReturnType<typeof lookupEnv>>,
    import("#runtime/registry/service.ts").Registry
  > =>
    Effect.gen(function* () {
      if (typeof prompt.value.prompt === "string") {
        return prompt.value.prompt
      }
      let text = ""
      for (const part of prompt.value.prompt) {
        if (part.type === "text") {
          text += part.content
        } else if (part.type === "include") {
          const included = yield* lookup("prompt", part.prompt, prompt)
          if (included === undefined) {
            return yield* new SetupError({
              message: `Prompt ${prompt.qualifiedName} includes ${part.prompt}, which is not defined`,
            })
          }
          if (trail.includes(included)) {
            return yield* new SetupError({
              message: `Prompts include each other: ${[...trail, included].map((d) => d.qualifiedName).join(" -> ")}`,
            })
          }
          text += yield* render(included, [...trail, included])
        } else {
          text += yield* renderVariablePart(part.property)
        }
      }
      return text
    })
  return yield* render(root, [root])
})

const toolGroupDefect = (messages: readonly ProviderMessage[]) => {
  const ids = new Set<string>()
  const answered = new Set<string>()
  for (const message of messages) {
    if (message.role === "tool") {
      if (!ids.has(message.toolCallId)) {
        return "orphan or mismatched tool result"
      }
      if (answered.has(message.toolCallId)) {
        return "duplicate tool result"
      }
      answered.add(message.toolCallId)
      continue
    }
    if (answered.size !== ids.size) {
      return "missing tool result before the next message"
    }
    answered.clear()
    ids.clear()
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        if (!call.id) {
          return "empty tool call id"
        }
        if (ids.has(call.id)) {
          return "duplicate tool call id"
        }
        ids.add(call.id)
      }
    }
  }
  return answered.size === ids.size ? undefined : "missing tool result at end of history"
}

export const redactMessages = (messages: ProviderMessage[], redact: (text: string) => string): ProviderMessage[] => {
  const part = (value: ContentPart) => carryLiftedLabel(value, projectPart(value, redact))
  const redactMessage = (message: ProviderMessage): ProviderMessage => {
    switch (message.role) {
      case "system": {
        return { ...message, content: redact(message.content) }
      }
      case "user": {
        return carryLiftedMessage(message, {
          ...message,
          content: typeof message.content === "string" ? redact(message.content) : message.content.map(part),
        })
      }
      case "tool": {
        const { content } = message
        if (typeof content === "string") {
          return { ...message, content: redact(content) }
        }
        if (Array.isArray(content)) {
          return { ...message, content: content.map(part) }
        }
        return {
          ...message,
          content:
            content.type === "text"
              ? { ...content, text: redact(content.text) }
              : { ...content, error: redact(content.error) },
        }
      }
      case "assistant": {
        return {
          ...message,
          ...(typeof message.content === "string" ? { content: redact(message.content) } : {}),
          ...(typeof message.reasoning === "string" ? { reasoning: redact(message.reasoning) } : {}),
          ...(message.reasoningDetails
            ? {
                reasoningDetails: carryDetailSource(
                  message.reasoningDetails,
                  message.reasoningDetails.map((detail) => projectDetail(detail, redact)),
                ),
              }
            : {}),
          ...(message.toolCalls
            ? {
                toolCalls: message.toolCalls.map((call) => ({
                  ...call,
                  arguments: mapStrings(call.arguments, redact, redact),
                  ...(call.extraContent ? { extraContent: mapStrings(call.extraContent, redact, redact) } : {}),
                })),
              }
            : {}),
        }
      }
      default: {
        return Function.absurd(message)
      }
    }
  }
  return messages.map(redactMessage)
}

export interface HistoryView {
  readonly side: Side
  turnStartSeq: number
  readonly includeChat: boolean
  readonly includePastTools: boolean
  readonly includeReasoning: boolean
  readonly acceptsDetails: (message: Message) => boolean
}

const callEntries = (message: Message) => {
  const parsed = Predicate.isNullish(message.tool_calls) ? undefined : parseJson(message.tool_calls)
  return Array.isArray(parsed)
    ? parsed.filter(
        (entry: unknown): entry is { id: string; function: Record<string, unknown> } =>
          Predicate.isObject(entry) && typeof entry.id === "string" && Predicate.isObject(entry.function),
      )
    : []
}

type Extras = WeakMap<object, Record<string, unknown> | undefined>

// Keep shared extras shared inside request hooks. Dispatch only the fields represented by JSON.
const jsonExtra = (value: unknown, copies: Extras) => {
  if (!Predicate.isObject(value) || Array.isArray(value)) {
    return undefined
  }
  if (copies.has(value)) {
    return copies.get(value)
  }
  const encoded = toJson(value)
  const copy: Record<string, unknown> | undefined = typeof encoded === "string" ? JSON.parse(encoded) : undefined
  copies.set(value, copy)
  return copy
}

export const toolCallsOf = (message: Message, copies: Extras = new WeakMap()): ProviderToolCallPart[] => {
  const extra =
    Predicate.isObject(message.metadata) && Predicate.isObject(message.metadata.tool_call_extra)
      ? message.metadata.tool_call_extra
      : {}
  return callEntries(message).map((entry) => {
    const args = typeof entry.function.arguments === "string" ? parseJson(entry.function.arguments) : undefined
    const extraContent = Object.hasOwn(extra, entry.id) ? jsonExtra(extra[entry.id], copies) : undefined
    return {
      id: entry.id,
      name: String(entry.function.name),
      arguments: Predicate.isObject(args) ? args : {},
      ...(extraContent === undefined ? {} : { extraContent }),
    }
  })
}

const describeAttachment = (ref: AttachmentRef) => {
  const size = ref.width !== undefined && ref.height !== undefined ? `, ${ref.width}x${ref.height}` : ""
  const description = ref.description === undefined ? "" : `: ${ref.description}`
  return `[Attachment ${ref.name} (${ref.mimeType}${size}) at ${ref.path}${description}]`
}

// Every reference reaches the model as the text description that Prompts section 7 gives older images, because the
// description carries the path that a later tool call needs.
const textOf = <A extends "" | null>(message: Message, empty: A): string | A => {
  if (!message.attachments?.length) {
    return message.content ?? empty
  }
  return [message.content ?? "", ...message.attachments.map(describeAttachment)]
    .filter((part) => part !== "")
    .join("\n")
}

type RowImages = ReadonlyMap<number, readonly ImagePart[]>
const NO_IMAGES: RowImages = new Map()

const visibleToPeer = (message: Message) =>
  Predicate.isNullish(message.tool_calls) || !!message.content || !!message.attachments?.length

const reasoningOf = (message: Message, view: HistoryView): Partial<ProviderAssistantMessage> => {
  if (!view.includeReasoning) {
    return {}
  }
  const details =
    Predicate.isNullish(message.reasoning_details) || !view.acceptsDetails(message)
      ? undefined
      : parseJson(message.reasoning_details)
  return {
    ...(Predicate.isNullish(message.reasoning_content) ? {} : { reasoning: message.reasoning_content }),
    ...(Array.isArray(details)
      ? {
          reasoningDetails: noteReasoningSource(
            details.filter(isDetail).map((d) => projectDetail(d)),
            message,
          ),
        }
      : {}),
  }
}

// The chat completions format puts each result right after the message that holds its call, in the order of the
// calls. A message stored between them, such as one a tool injected while its call ran, follows the last result. A
// result belongs to the nearest earlier message that lists its call id. The stored order does not change, and the
// order is undefined when the stored order already is the request order, which is the usual case.
const NO_CALLS: ProviderToolCallPart[] = []

// A hook can add a message that has no stored position.
export interface RequestRow {
  readonly message: Message
  readonly seq?: number
  readonly callerSeq?: number | null
  readonly filtered?: boolean
}

const requestOrder = (history: readonly RequestRow[], callsAt: (index: number) => readonly { id: string }[]) => {
  const bySeq = new Map<number, number>()
  const holder = new Map<string, number>()
  // Repair the stored order only across an uninterrupted span of original rows.
  // Synthetic or reordered hook output must reach the final group check in the order supplied.
  const span: number[] = []
  let start = 0
  let previous: number | undefined
  for (const [index, row] of history.entries()) {
    if (previous === undefined || row.seq === undefined || row.seq <= previous) {
      start = index
    }
    span.push(start)
    previous = row.seq
  }
  const holderOf = ({ message, seq, callerSeq }: RequestRow, index: number) => {
    if (message.role === "tool") {
      const at = Predicate.isNullish(callerSeq) ? holder.get(message.tool_call_id ?? "") : bySeq.get(callerSeq)
      return at !== undefined && span[index] === span[at] ? at : undefined
    }
    if (seq !== undefined) {
      bySeq.set(seq, index)
    }
    for (const call of callsAt(index)) {
      holder.set(call.id, index)
    }
    return undefined
  }
  let last = -1
  let position = -1
  let stored = true
  for (const [index, row] of history.entries()) {
    const { message } = row
    const at = holderOf(row, index)
    if (message.role !== "tool") {
      last = index
      position = -1
    } else if (at !== undefined) {
      const next = callsAt(at).findIndex((call) => call.id === message.tool_call_id)
      if (at !== last || next < position) {
        stored = false
      }
      position = next
    }
  }
  if (stored) {
    return undefined
  }
  holder.clear()
  const results = new Map<number, number[]>()
  const moved = new Set<number>()
  for (const [index, message] of history.entries()) {
    const at = holderOf(message, index)
    if (at === undefined) {
      continue
    }
    moved.add(index)
    const group = results.get(at)
    if (group) {
      group.push(index)
    } else {
      results.set(at, [index])
    }
  }
  const order: number[] = []
  for (const index of history.keys()) {
    if (moved.has(index)) {
      continue
    }
    order.push(index)
    const ids = callsAt(index).map((call) => call.id)
    const at = (result: number) => ids.indexOf(history[result]?.message.tool_call_id ?? "")
    order.push(...(results.get(index) ?? []).toSorted((a, b) => at(a) - at(b)))
  }
  return order
}

// Rule 26's tests on a reference alone. Each field is read once, and the slot holds the parsed path.
const imageSlot = (ref: unknown): ImageSlot | undefined => {
  if (!Predicate.isObject(ref)) {
    return undefined
  }
  const { path, id, mimeType } = ref
  if (typeof mimeType !== "string" || !mimeType.startsWith("image/") || typeof id !== "string" || id === "") {
    return undefined
  }
  const parsed = typeof path === "string" ? toFilePath(path) : undefined
  return parsed !== undefined && Result.isSuccess(parsed) ? { path: parsed.success, id } : undefined
}

// Rule 26 in order. Only a row that rendering emitted as a user or tool message can carry images. The map holds the
// rows newest first.
export const selectImages = (
  rows: readonly RequestRow[],
  emitted: Pick<ReadonlySet<number>, "has">,
  options: { readonly supportsImages: boolean; readonly recentImageThreshold: number },
): ReadonlyMap<number, readonly ImageSlot[]> => {
  const selected = new Map<number, readonly ImageSlot[]>()
  if (!options.supportsImages) {
    return selected
  }
  const oldest = Math.max(0, rows.length - options.recentImageThreshold)
  for (let index = rows.length - 1; index >= oldest; index--) {
    if (!emitted.has(index)) {
      continue
    }
    const row = rows[index]
    if (row === undefined) {
      continue
    }
    const attachments: unknown = row.message.attachments
    const slots = Array.isArray(attachments) ? attachments.flatMap((ref) => imageSlot(ref) ?? []) : []
    if (slots.length > 0) {
      selected.set(index, slots)
    }
  }
  return selected
}

// Rule 26's request budget counts the images sent. Newest first, a reference becomes a part while the parts hold at most
// 20 MiB, and once the budget refuses one, every older reference keeps its description. A reference that fails a file
// test keeps its description without ending the walk.
const sentImages = (
  selected: ReadonlyMap<number, readonly ImageSlot[]>,
  stored: ReadonlyMap<string, StoredImage>,
): RowImages => {
  const parts = new Map<number, ImagePart[]>()
  const encoded = new Map<string, string>()
  let room = requestImageBytes
  for (const [index, slots] of selected) {
    for (const slot of slots) {
      const key = slotKey(slot)
      const image = stored.get(key)
      if (image === undefined) {
        continue
      }
      if (image.bytes === undefined || image.size > room) {
        return parts
      }
      room -= image.size
      const data = encoded.get(key) ?? Base64.encode(image.bytes)
      encoded.set(key, data)
      const sent = parts.get(index) ?? []
      sent.push(markAttachmentPart({ type: "image", data, mediaType: image.mediaType }))
      parts.set(index, sent)
    }
  }
  return parts
}

// Section 9 rule 1: a step with no eligible reference reads no file.
const requestImages = Effect.fnUntraced(function* (
  rows: readonly RequestRow[],
  emitted: Pick<ReadonlySet<number>, "has">,
  side: SideScope,
  { services, thread }: ThreadScope,
) {
  const selected = selectImages(rows, emitted, {
    supportsImages: someIndex(side.candidates, imageCapable),
    recentImageThreshold: side.turn.prompt.value.recentImageThreshold ?? 10,
  })
  if (selected.size === 0) {
    return NO_IMAGES
  }
  const slots = [...selected.values()].flat()
  return sentImages(selected, yield* Context.get(services, FileStore).imageBytes(thread.id, slots, side.write.origin))
})

interface Rendered {
  readonly messages: readonly ProviderMessage[]
  // The history index of each emitted user or tool message, mapped to its position in messages.
  readonly emitted: ReadonlyMap<number, number>
}

// Rule 26: selection reads the rows that rendering emitted, so the two cannot disagree on what a request sends. A visit
// emits at most one message.
const renderRows = (
  history: readonly RequestRow[],
  order: readonly number[] | undefined,
  visit: (row: RequestRow, index: number) => void,
  messages: readonly ProviderMessage[],
): Rendered => {
  const emitted = new Map<number, number>()
  const step = (row: RequestRow, index: number) => {
    const at = messages.length
    visit(row, index)
    const role = messages[at]?.role
    if (role === "user" || role === "tool") {
      emitted.set(index, at)
    }
  }
  if (order === undefined) {
    for (const [index, row] of history.entries()) {
      step(row, index)
    }
  } else {
    for (const index of order) {
      step(history[index] as RequestRow, index)
    }
  }
  return { messages, emitted }
}

// Rule 28: an emitted user message or tool result gets its text and descriptions, then its images. An error result
// holds them as parts until the lift.
const withImages = (message: ProviderMessage, images: readonly ImagePart[]): AssembledMessage => {
  if (message.role !== "user" && message.role !== "tool") {
    return message
  }
  const { content } = message
  if (typeof content === "string") {
    return { ...message, content: [{ type: "text", text: content }, ...images] }
  }
  if (message.role === "tool" && !Array.isArray(content) && content.type === "error") {
    return { ...message, content: errorContent([{ type: "text", text: content.error }, ...images]) }
  }
  return message
}

const attachImages = ({ messages, emitted }: Rendered, images: RowImages): AssembledMessage[] => {
  const attached: AssembledMessage[] = [...messages]
  for (const [index, parts] of images) {
    const at = emitted.get(index)
    const message = at === undefined ? undefined : messages[at]
    if (at !== undefined && message !== undefined) {
      attached[at] = withImages(message, parts)
    }
  }
  return attached
}

// The calls each row shows: its own calls when the view admits them, and none otherwise. Only a legacy or synthetic
// result needs to resolve its holder by id, so a hidden row's call ids are kept only then. A hidden holder can shadow
// a visible id.
const callsOfRows = (history: readonly RequestRow[], view: HistoryView, own: string, other: string) => {
  const needsIds = someIndex(
    history,
    ({ message, callerSeq }) => message.role === "tool" && Predicate.isNullish(callerSeq),
  )
  const hiddenIds = new Map<number, { id: string }[]>()
  const extras: Extras = new WeakMap()
  const parsed = history.map(({ message, seq }, index) => {
    if (Predicate.isNullish(message.tool_calls) || (message.role !== own && message.role !== other)) {
      return NO_CALLS
    }
    if (message.role === own && (view.includePastTools || seq === undefined || seq >= view.turnStartSeq)) {
      return toolCallsOf(message, extras)
    }
    if (needsIds) {
      hiddenIds.set(index, callEntries(message))
    }
    return NO_CALLS
  })
  return { needsIds, parsed, callsAt: (index: number) => hiddenIds.get(index) ?? parsed[index] ?? NO_CALLS }
}

// A stored result is shown with its call. A hook's filtered result whose holder is not hidden is shown as well.
const resultShown = (
  { message, seq, callerSeq, filtered }: RequestRow,
  shownCalls: ReadonlyMap<string, boolean>,
  shownBySeq: ReadonlyMap<number, readonly ProviderToolCallPart[]>,
) => {
  if (seq === undefined) {
    return true
  }
  const id = message.tool_call_id ?? ""
  const calls = Predicate.isNullish(callerSeq) ? undefined : shownBySeq.get(callerSeq)
  const visible = Predicate.isNullish(callerSeq) ? shownCalls.get(id) : someIndex(calls ?? [], (call) => call.id === id)
  const hidden = Predicate.isNullish(callerSeq) ? visible === false : calls?.length === 0
  return visible === true || (filtered === true && !hidden)
}

// Runtime section 4: a side's own turns are assistant turns, the other side's are user turns, and the other
// side's tool calls stay hidden. History before the message that started the turn is past history, which
// includeChat and includePastTools admit. A call and its result are shown or hidden together.
const toProviderMessages = (history: readonly RequestRow[], view: HistoryView): Rendered => {
  const own = roleOf(view.side)
  const other = roleOf(view.side === "a" ? "b" : "a")
  const shownCalls = new Map<string, boolean>()
  const shownBySeq = new Map<number, readonly ProviderToolCallPart[]>()
  const messages: ProviderMessage[] = []
  const { needsIds, parsed, callsAt } = callsOfRows(history, view, own, other)
  const visitResult = (row: RequestRow) => {
    if (!resultShown(row, shownCalls, shownBySeq)) {
      return
    }
    const { message } = row
    const text = textOf(message, "")
    messages.push({
      role: "tool",
      toolCallId: message.tool_call_id ?? "",
      toolName: message.name ?? "",
      content: message.tool_status === "error" ? { type: "error", error: text } : text,
    })
  }
  const visitOwn = ({ message, seq }: RequestRow, index: number, past: boolean) => {
    const calls = parsed[index] ?? NO_CALLS
    const showCalls = calls.length > 0
    if (seq !== undefined && (calls.length || (past && !view.includePastTools))) {
      shownBySeq.set(seq, calls)
    }
    if (needsIds) {
      for (const call of callsAt(index)) {
        shownCalls.set(call.id, showCalls)
      }
    }
    const content = !past || view.includeChat ? textOf(message, null) : null
    if (past && !showCalls && (content ?? "") === "") {
      return
    }
    messages.push({
      role: "assistant",
      content,
      ...(showCalls ? { toolCalls: calls } : {}),
      ...reasoningOf(message, view),
    })
  }
  const visit = (row: RequestRow, index: number) => {
    const { message, seq } = row
    const past = seq !== undefined && seq < view.turnStartSeq
    const showChat = !past || view.includeChat
    switch (message.role) {
      case "tool": {
        return visitResult(row)
      }
      case "system": {
        if (showChat) {
          messages.push({ role: "system", content: message.content ?? "" })
        }
        return
      }
      case own: {
        return visitOwn(row, index, past)
      }
      case other: {
        if (seq !== undefined) {
          shownBySeq.set(seq, NO_CALLS)
          for (const call of callsAt(index)) {
            shownCalls.set(call.id, false)
          }
        }
        const content = textOf(message, "")
        if (showChat && visibleToPeer(message)) {
          messages.push({ role: "user", content })
        }
        break
      }
      // no default
    }
  }
  return renderRows(history, requestOrder(history, callsAt), visit, messages)
}

const isImage = (part: ContentPart): part is ImagePart | ImageUrlPart =>
  part.type === "image" || part.type === "image_url"

// What a result keeps when its images leave: its other parts in order. Text parts that end up adjacent join into one,
// before the final check, so that redaction sees a secret split across them. A result without a file part becomes one
// string, and a result of only images keeps a placeholder, so no tool message is empty.
function keptContent(parts: ErrorParts["parts"]): string
function keptContent(parts: readonly ContentPart[]): string | (TextPart | FilePart)[]
function keptContent(parts: readonly ContentPart[]): string | (TextPart | FilePart)[] {
  const kept: (TextPart | FilePart)[] = []
  for (const part of parts) {
    if (isImage(part)) {
      continue
    }
    const last = kept.at(-1)
    if (part.type === "text" && last?.type === "text") {
      kept[kept.length - 1] = { type: "text", text: `${last.text}\n${part.text}` }
    } else {
      kept.push(part)
    }
  }
  const [first] = kept
  if (kept.length > 1 || first?.type === "file") {
    return kept
  }
  const text = first?.text ?? ""
  return text === "" && someIndex(parts, isImage) ? "[image content]" : text
}

const liftResult = (content: ProviderToolResultContent | ErrorParts) => {
  if (Array.isArray(content)) {
    return { content: keptContent(content), images: content.filter(isImage) }
  }
  if (typeof content === "string" || !("parts" in content)) {
    return { content, images: [] }
  }
  return {
    content: { type: "error" as const, error: keptContent(content.parts) },
    images: content.parts.filter(isImage),
  }
}

// Rule 29: after the last hook, the image parts of each run of tool results move into one user message after the run,
// each result's images after a label that names its call, in the order the results arrive. A run without images adds
// no message, and no tool message keeps an image part.
export const liftToolImages = (messages: readonly AssembledMessage[]): ProviderMessage[] => {
  const lifted: ProviderMessage[] = []
  let images: ContentPart[] = []
  const endRun = () => {
    if (images.length > 0) {
      lifted.push(markLiftedMessage({ role: "user", content: images }))
    }
    images = []
  }
  for (const message of messages) {
    if (message.role !== "tool") {
      endRun()
      lifted.push(message)
      continue
    }
    const result = liftResult(message.content)
    if (result.images.length > 0) {
      images.push(
        markLiftedLabel({ type: "text", text: `[Images from tool call ${message.toolCallId} (${message.toolName})]` }),
      )
    }
    images.push(...result.images)
    lifted.push({ ...message, content: result.content })
  }
  endRun()
  return lifted
}

const withoutReasoning = (message: ProviderMessage): ProviderMessage => {
  if (message.role !== "assistant") {
    return message
  }
  const { reasoning: _reasoning, reasoningDetails: _details, ...rest } = message
  return rest
}

const buildRequest = (
  turn: PromptSideValue,
  system: string,
  messages: readonly ProviderMessage[],
  signal: AbortSignal,
  lifecycle: readonly ProviderTool[],
): ProviderRequest => {
  const prompt = turn.prompt.value
  const model = turn.model.value
  const tools = [...[...turn.tools.values()].map((tool) => tool.definition), ...lifecycle]
  const { reasoning } = prompt
  const levels = model.capabilities?.reasoningLevels
  const providerOptions =
    model.providerOptions === undefined && prompt.providerOptions === undefined
      ? undefined
      : { ...model.providerOptions, ...prompt.providerOptions }
  return {
    model: model.model,
    messages: [{ role: "system", content: system }, ...messages],
    ...(tools.length === 0 ? {} : { tools }),
    ...(tools.length === 0 || prompt.toolChoice === undefined ? {} : { toolChoice: prompt.toolChoice }),
    ...(prompt.parallelToolCalls === undefined ? {} : { parallelToolCalls: prompt.parallelToolCalls }),
    ...(reasoning === undefined
      ? {}
      : {
          reasoning: {
            ...(reasoning.level === undefined ? {} : { level: reasoning.level }),
            ...(reasoning.level === undefined || levels === undefined ? {} : { levels }),
            ...(reasoning.maxTokens === undefined ? {} : { maxTokens: reasoning.maxTokens }),
            ...(reasoning.exclude === undefined ? {} : { exclude: reasoning.exclude }),
          },
        }),
    ...(providerOptions === undefined ? {} : { providerOptions }),
    signal,
  }
}

// A hook's value may be too deep to compare. Then it is not the stored message.
const sameButId = (stored: Message, returned: Message) => {
  try {
    return Equal.equals(stored, { ...returned, id: stored.id })
  } catch {
    return false
  }
}

// No fiber may insert between taking the persisted snapshot and starting filter_messages.
const requestHistory = Effect.fnUntraced(
  function* (history: History, view: HistoryView, hooks: HookScope, nested: boolean) {
    // Fix rule F2: the filters the position will run decide which history it reads.
    const filters = { selected: yield* selectPosition(hooks, "filter_messages"), invoked: 0 }
    const hasFilter = filters.selected.length > 0
    const snapshotRows =
      !hasFilter && !view.includeChat && !view.includePastTools
        ? yield* history.since(view.turnStartSeq)
        : yield* history.read
    const rows = nested ? snapshotRows.rows : snapshotRows.rows.filter((row) => !row.message.depth)
    const total = "total" in snapshotRows ? snapshotRows.total : rows.length
    if (!hasFilter) {
      return { rows, total }
    }
    const snapshot = rows.map((row) => row.message)
    const filtered = yield* transformHooks(hooks, "filter_messages", [], snapshot, {
      copyInitial: (messages) => messages.map(copyMessage),
      progress: filters,
    })
    if (filtered === snapshot) {
      return { rows, total }
    }
    let byId: Map<string, (typeof rows)[number]> | undefined
    let retainedIds: Set<string> | undefined
    const retainedResults = new Set<number>()
    const mapped = filtered.map((message, index) => {
      let row = rows[index]
      if (row?.message.id !== message.id) {
        byId ??= new Map(rows.map((entry) => [entry.message.id, entry]))
        const stored = byId.get(message.id)
        // A caller renamed in place keeps its sequence. A copy alongside the original is new.
        if (!stored && row && Predicate.isNotNullish(message.tool_calls) && sameButId(row.message, message)) {
          retainedIds ??= new Set(filtered.map((entry) => entry.id))
          if (!retainedIds.has(row.message.id)) {
            return row
          }
        }
        row = stored
      }
      if (row && row.message.role !== message.role) {
        // Changing perspective cannot promote a stored peer call into an own-side call.
        const promoted = message.role === roleOf(view.side) && Predicate.isNotNullish(row.message.tool_calls)
        return { message: promoted ? { ...message, tool_calls: null } : message, filtered: true }
      }
      if (row && message.role === "tool") {
        if (row.message.tool_call_id !== message.tool_call_id || retainedResults.has(row.seq)) {
          return { message, filtered: true }
        }
        retainedResults.add(row.seq)
      }
      return row ? { message, seq: row.seq, callerSeq: row.callerSeq, filtered: true } : { message, filtered: true }
    })
    return { rows: mapped, total }
  },
  Effect.provideService(Scheduler.PreventSchedulerYield, true),
)

export const assembleRequest = Effect.fnUntraced(function* (side: SideScope, scope: ThreadScope) {
  const { turn, view } = side
  const { hooks, parent } = side.write
  const { history, secrets, run, record, thread } = scope
  // Runtime section 4 orders the seven steps of an assembly. Creation arguments render only on a child's side prompts
  // (rule 30). A nested prompt tool, which has a parent message, renders its own call's inputs alone (rule 29).
  const args = yield* renderArguments(turn.prompt, parent ? { ...thread, creationArguments: null } : thread)
  const used = new Set<string>()
  const rendered = yield* appendAmbientSkills(yield* renderSystemPrompt(turn, secrets, args, used), thread.owner, {
    kind: "flow",
    flowId: run.flowId,
  })
  yield* record("assemble", "interpolate the system prompt")
  const system = yield* transformHooks(hooks, "after_system_message", [], rendered)
  yield* record("assemble", `after_system_message, ${countHooks(hooks, "after_system_message")} hooks`)
  const { rows: historyRows, total } = yield* requestHistory(history, view, hooks, !!parent)
  yield* record("assemble", `snapshot, ${total} messages`)
  yield* record("assemble", `filter_messages, ${countHooks(hooks, "filter_messages")} hooks`)
  const sent = toProviderMessages(historyRows, view)
  const transformed = attachImages(sent, yield* requestImages(historyRows, sent.emitted, side, scope))
  yield* record("assemble", `transform, ${transformed.length} provider messages`)
  const prefiltered =
    countHooks(hooks, "prefilter_llm_history") > 0
      ? (yield* transformHooks(
          hooks,
          "prefilter_llm_history",
          [],
          transformed.map((message) => tagLLMMessage(message, toLLMMessage(message))),
        )).map((message) => carryFromLLM(message, fromLLMMessage(message)))
      : transformed
  // Messages section 1.3: a prompt that sets reasoning.include to false sends no reasoning, whatever a hook
  // put back.
  const lifted = liftToolImages(prefiltered)
  const messages = view.includeReasoning ? lifted : lifted.map(withoutReasoning)
  yield* record("assemble", `prefilter_llm_history, ${countHooks(hooks, "prefilter_llm_history")} hooks`)
  const beforeRequest = run.stopAtBoundary()
  if (beforeRequest || run.turns.handoff) {
    return undefined
  }
  // Rule 9: the lifecycle tools are read after the last hook that can change the parent's flags, and a required tool
  // choice counts this same list.
  // Rule 10: each candidate checks a required tool choice against its own request, provider tools included.
  const lifecycle = yield* lifecycleDefinitions(turn, secrets)
  const request = buildRequest(turn, system, messages, run.signal, lifecycle)
  const defect = toolGroupDefect(request.messages)
  if (defect) {
    return yield* new SetupError({ message: `Invalid model request: ${defect}` })
  }
  // Review finding 1 and Copilot T1: refresh transferred rows before the final check and recheck interpolated names.
  yield* refreshTransferred(thread.id, turn.prompt.qualifiedName, used, secrets)
  if (secrets.values.size) {
    request.messages = redactMessages(request.messages, redactor(secrets.values))
  }
  yield* record("assemble", `dispatch, ${request.messages.length} messages, ${request.tools?.length ?? 0} tools`)
  return request
})
