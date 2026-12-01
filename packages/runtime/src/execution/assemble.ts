import type {
  AttachmentRef,
  ContentPart,
  ImagePart,
  ImageUrlPart,
  Message,
  PromptDefinition,
  ProviderAssistantMessage,
  ProviderMessage,
  ProviderRequest,
  ProviderToolCallPart,
  ProviderToolResultContent,
} from "@standardagents/spec"
import { Effect, Equal, Predicate, Scheduler } from "effect"
import { ZodObject, ZodPipe, ZodUnion } from "zod"
import { type EnvScope, lookupEnv, type Secrets } from "#runtime/execution/env.ts"
import { copyMessage, type History } from "#runtime/execution/history.ts"
import { countHooks, type HookScope, transformHooks } from "#runtime/execution/hooks.ts"
import {
  type AssembledMessage,
  type ErrorParts,
  fromLLMMessage,
  isDetail,
  projectDetail,
  projectPart,
  toLLMMessage,
} from "#runtime/execution/llm-history.ts"
import { isPlain, mapStrings, redactor, sanitize } from "#runtime/execution/redact.ts"
import type { SideScope, ThreadScope } from "#runtime/execution/step.ts"
import { type Loaded, lookup, type PromptSideValue, roleOf, SetupError, type Side } from "#runtime/execution/turn.ts"
import type { Definition } from "#runtime/registry/definition.ts"
import { parseJson, toJson } from "#runtime/store/json.ts"
import { someIndex } from "#runtime/untrusted.ts"

export const promptScope = (turn: PromptSideValue): EnvScope => ({
  agent: turn.agent.value.env,
  toolEntry: turn.entryEnv,
  prompt: turn.prompt.value.env,
})

export const validatedArguments = Effect.fnUntraced(function* (
  prompt: Loaded<PromptDefinition>,
  args: Readonly<Record<string, unknown>>,
) {
  const schema = prompt.value.requiredSchema
  if (!schema) return undefined
  const invalid = () =>
    new SetupError({ message: `Arguments for prompt ${prompt.qualifiedName} do not match its requiredSchema` })
  const result = yield* Effect.tryPromise({ try: () => schema.safeParseAsync(structuredClone(args)), catch: invalid })
  if (!result.success) return yield* invalid()
  return yield* Effect.try({
    try: () => {
      const output: unknown = result.data
      if (!Predicate.isObject(output) || Array.isArray(output) || !isPlain(output)) throw invalid()
      return Object.fromEntries(Object.entries(output))
    },
    catch: invalid,
  })
})

function declaresArgument(schema: unknown, property: string): boolean {
  if (schema instanceof ZodObject) return Object.hasOwn(schema.shape, property)
  if (schema instanceof ZodPipe) return declaresArgument(schema.out, property)
  return schema instanceof ZodUnion && someIndex(schema.options, (branch) => declaresArgument(branch, property))
}

export const renderSystemPrompt = Effect.fn("renderSystemPrompt")(function* (
  turn: PromptSideValue,
  secrets: Secrets,
  validated: Readonly<Record<string, unknown>> | undefined,
) {
  const root = turn.prompt
  const variables = root.value.variables ?? []
  const scope = promptScope(turn)
  for (const variable of variables)
    if (variable.required && (yield* lookupEnv(scope, variable.name, secrets)) === undefined)
      return yield* new SetupError({
        message: `Prompt ${root.qualifiedName} requires variable ${variable.name}, which has no value`,
      })
  const render = (
    prompt: Loaded<PromptDefinition>,
    trail: ReadonlyArray<Definition>,
  ): Effect.Effect<
    string,
    SetupError | Effect.Error<ReturnType<typeof lookupEnv>>,
    import("#runtime/registry/Registry.ts").Registry
  > =>
    Effect.gen(function* () {
      if (typeof prompt.value.prompt === "string") return prompt.value.prompt
      let text = ""
      for (const part of prompt.value.prompt) {
        if (part.type === "text") text += part.content
        else if (part.type === "include") {
          const included = yield* lookup("prompt", part.prompt, prompt)
          if (included === undefined)
            return yield* new SetupError({
              message: `Prompt ${prompt.qualifiedName} includes ${part.prompt}, which is not defined`,
            })
          if (trail.includes(included))
            return yield* new SetupError({
              message: `Prompts include each other: ${[...trail, included].map((d) => d.qualifiedName).join(" -> ")}`,
            })
          text += yield* render(included, [...trail, included])
        } else {
          const variable = variables.find((candidate) => candidate.name === part.property)
          if (secrets.names.has(part.property))
            return yield* new SetupError({
              message: `Prompt ${root.qualifiedName} interpolates variable ${part.property}, which a declaration or the provider config marks secret. A system prompt never holds a secret.`,
            })
          if (validated && Object.hasOwn(validated, part.property)) {
            const value = validated[part.property]
            if (value !== undefined) {
              const encoded =
                typeof value === "string"
                  ? value
                  : yield* Effect.try({
                      try: () => {
                        const text = JSON.stringify(value)
                        if (text === undefined) throw new TypeError()
                        return text
                      },
                      catch: () =>
                        new SetupError({
                          message: `Argument ${part.property} for prompt ${root.qualifiedName} is not JSON`,
                        }),
                    })
              text += sanitize(redactor(secrets.values)(encoded))
              continue
            }
            if (!variable) continue
          }
          if (validated && !variable && declaresArgument(root.value.requiredSchema, part.property)) continue
          if (variable === undefined || variable.type !== "text")
            return yield* new SetupError({
              message: `Prompt ${root.qualifiedName} interpolates ${part.property}, which it does not declare as a text variable. A system prompt holds only declared text variables, never a secret.`,
            })
          const found = yield* lookupEnv(scope, part.property, secrets)
          if (found?.fromInstance === true)
            return yield* new SetupError({
              message: `Prompt ${root.qualifiedName} interpolates variable ${part.property}, whose value comes from the runtime instance environment. Spindle treats every instance value as secret, and a system prompt never holds a secret.`,
            })
          if (found?.secret)
            return yield* new SetupError({
              message: `Prompt ${root.qualifiedName} interpolates secret thread variable ${part.property}`,
            })
          text += found?.value ?? ""
        }
      }
      return text
    })
  return yield* render(root, [root])
})

function toolGroupDefect(messages: ReadonlyArray<ProviderMessage>) {
  const ids = new Set<string>()
  const answered = new Set<string>()
  for (const message of messages) {
    if (message.role === "tool") {
      if (!ids.has(message.toolCallId)) return "orphan or mismatched tool result"
      if (answered.has(message.toolCallId)) return "duplicate tool result"
      answered.add(message.toolCallId)
      continue
    }
    if (answered.size !== ids.size) return "missing tool result before the next message"
    answered.clear()
    ids.clear()
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) {
        if (!call.id) return "empty tool call id"
        if (ids.has(call.id)) return "duplicate tool call id"
        ids.add(call.id)
      }
    }
  }
  return answered.size !== ids.size ? "missing tool result at end of history" : undefined
}

function redactMessages(messages: ProviderMessage[], redact: (text: string) => string): ProviderMessage[] {
  const part = (value: ContentPart) => projectPart(value, redact)
  function redactMessage(message: ProviderMessage): ProviderMessage {
    switch (message.role) {
      case "system":
        return { ...message, content: redact(message.content) }
      case "user":
        return {
          ...message,
          content: typeof message.content === "string" ? redact(message.content) : message.content.map(part),
        }
      case "tool": {
        const content = message.content
        return {
          ...message,
          content:
            typeof content === "string"
              ? redact(content)
              : Array.isArray(content)
                ? content.map(part)
                : content.type === "text"
                  ? { ...content, text: redact(content.text) }
                  : { ...content, error: redact(content.error) },
        }
      }
      case "assistant":
        return {
          ...message,
          ...(typeof message.content === "string" ? { content: redact(message.content) } : {}),
          ...(typeof message.reasoning === "string" ? { reasoning: redact(message.reasoning) } : {}),
          ...(message.reasoningDetails
            ? {
                reasoningDetails: message.reasoningDetails.map((detail) => projectDetail(detail, redact)),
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

function callEntries(message: Message) {
  const parsed = message.tool_calls == null ? undefined : parseJson(message.tool_calls)
  return Array.isArray(parsed)
    ? parsed.filter(
        (entry: unknown): entry is { id: string; function: Record<string, unknown> } =>
          Predicate.isObject(entry) && typeof entry.id === "string" && Predicate.isObject(entry.function),
      )
    : []
}

type Extras = WeakMap<object, Record<string, unknown> | undefined>

// Keep shared extras shared inside request hooks. Dispatch only the fields represented by JSON.
function jsonExtra(value: unknown, copies: Extras) {
  if (!Predicate.isObject(value) || Array.isArray(value)) return undefined
  if (copies.has(value)) return copies.get(value)
  const encoded = toJson(value)
  const copy: Record<string, unknown> | undefined = typeof encoded === "string" ? JSON.parse(encoded) : undefined
  copies.set(value, copy)
  return copy
}

export const toolCallsOf = (message: Message, copies: Extras = new WeakMap()): Array<ProviderToolCallPart> => {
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

// The thread file system arrives in M3. Until then no attachment bytes exist, so every reference reaches
// the model as the text description that Prompts section 7 gives older images.
const textOf = <A extends "" | null>(message: Message, empty: A): string | A => {
  if (!message.attachments?.length) return message.content ?? empty
  return [message.content ?? "", ...message.attachments.map(describeAttachment)]
    .filter((part) => part !== "")
    .join("\n")
}

const visibleToPeer = (message: Message) =>
  message.tool_calls == null || !!message.content || !!message.attachments?.length

const reasoningOf = (message: Message, view: HistoryView): Partial<ProviderAssistantMessage> => {
  if (!view.includeReasoning) return {}
  const details =
    message.reasoning_details == null || !view.acceptsDetails(message)
      ? undefined
      : parseJson(message.reasoning_details)
  return {
    ...(message.reasoning_content == null ? {} : { reasoning: message.reasoning_content }),
    ...(Array.isArray(details) ? { reasoningDetails: details.filter(isDetail).map((d) => projectDetail(d)) } : {}),
  }
}

// The chat completions format puts each result right after the message that holds its call, in the order of the
// calls. A message stored between them, such as one a tool injected while its call ran, follows the last result. A
// result belongs to the nearest earlier message that lists its call id. The stored order does not change, and the
// order is undefined when the stored order already is the request order, which is the usual case.
const NO_CALLS: Array<ProviderToolCallPart> = []

// A hook can add a message that has no stored position.
interface RequestRow {
  readonly message: Message
  readonly seq?: number
  readonly callerSeq?: number | null
  readonly filtered?: boolean
}

const requestOrder = (
  history: ReadonlyArray<RequestRow>,
  callsAt: (index: number) => ReadonlyArray<{ id: string }>,
) => {
  const bySeq = new Map<number, number>()
  const holder = new Map<string, number>()
  // Repair the stored order only across an uninterrupted span of original rows.
  // Synthetic or reordered hook output must reach the final group check in the order supplied.
  const span: number[] = []
  let start = 0
  let previous: number | undefined
  for (const [index, row] of history.entries()) {
    if (previous === undefined || row.seq === undefined || row.seq <= previous) start = index
    span.push(start)
    previous = row.seq
  }
  const holderOf = ({ message, seq, callerSeq }: RequestRow, index: number) => {
    if (message.role === "tool") {
      const at = callerSeq != null ? bySeq.get(callerSeq) : holder.get(message.tool_call_id ?? "")
      return at !== undefined && span[index] === span[at] ? at : undefined
    }
    if (seq !== undefined) bySeq.set(seq, index)
    for (const call of callsAt(index)) holder.set(call.id, index)
    return undefined
  }
  let last = -1
  let position = -1
  let stored = true
  history.forEach((row, index) => {
    const { message } = row
    const at = holderOf(row, index)
    if (message.role !== "tool") {
      last = index
      position = -1
    } else if (at !== undefined) {
      const next = callsAt(at).findIndex((call) => call.id === message.tool_call_id)
      if (at !== last || next < position) stored = false
      position = next
    }
  })
  if (stored) return undefined
  holder.clear()
  const results = new Map<number, Array<number>>()
  const moved = new Set<number>()
  history.forEach((message, index) => {
    const at = holderOf(message, index)
    if (at === undefined) return
    moved.add(index)
    const group = results.get(at)
    if (group) group.push(index)
    else results.set(at, [index])
  })
  const order: Array<number> = []
  history.forEach((_message, index) => {
    if (moved.has(index)) return
    order.push(index)
    const ids = callsAt(index).map((call) => call.id)
    const at = (result: number) => ids.indexOf(history[result]?.message.tool_call_id ?? "")
    order.push(...(results.get(index) ?? []).sort((a, b) => at(a) - at(b)))
  })
  return order
}

// Runtime section 4: a side's own turns are assistant turns, the other side's are user turns, and the other
// side's tool calls stay hidden. History before the message that started the turn is past history, which
// includeChat and includePastTools admit. A call and its result are shown or hidden together.
const toProviderMessages = (history: ReadonlyArray<RequestRow>, view: HistoryView): Array<ProviderMessage> => {
  const own = roleOf(view.side)
  const other = roleOf(view.side === "a" ? "b" : "a")
  const shownCalls = new Map<string, boolean>()
  const shownBySeq = new Map<number, ReadonlyArray<ProviderToolCallPart>>()
  const messages: Array<ProviderMessage> = []
  // Only a legacy or synthetic result needs to resolve its holder by id. A hidden holder can shadow a visible id.
  const needsIds = someIndex(history, ({ message, callerSeq }) => message.role === "tool" && callerSeq == null)
  const hiddenIds = new Map<number, Array<{ id: string }>>()
  const extras: Extras = new WeakMap()
  const parsed = history.map(({ message, seq }, index) => {
    if (message.tool_calls == null || (message.role !== own && message.role !== other)) return NO_CALLS
    if (message.role === own && (view.includePastTools || seq === undefined || seq >= view.turnStartSeq))
      return toolCallsOf(message, extras)
    if (needsIds) hiddenIds.set(index, callEntries(message))
    return NO_CALLS
  })
  const callsAt = (index: number) => hiddenIds.get(index) ?? parsed[index] ?? NO_CALLS
  const visitResult = ({ message, seq, callerSeq, filtered }: RequestRow) => {
    if (seq !== undefined) {
      const id = message.tool_call_id ?? ""
      const calls = callerSeq == null ? undefined : shownBySeq.get(callerSeq)
      const visible = callerSeq == null ? shownCalls.get(id) : someIndex(calls ?? [], (call) => call.id === id)
      const hidden = callerSeq == null ? visible === false : calls?.length === 0
      if (!visible && (!filtered || hidden)) return
    }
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
    if (seq !== undefined && (calls.length || (past && !view.includePastTools))) shownBySeq.set(seq, calls)
    if (needsIds) for (const call of callsAt(index)) shownCalls.set(call.id, showCalls)
    const content = !past || view.includeChat ? textOf(message, null) : null
    if (past && !showCalls && (content ?? "") === "") return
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
      case "tool":
        return visitResult(row)
      case "system":
        if (showChat) messages.push({ role: "system", content: message.content ?? "" })
        return
      case own:
        return visitOwn(row, index, past)
      case other: {
        if (seq !== undefined) {
          shownBySeq.set(seq, NO_CALLS)
          for (const call of callsAt(index)) shownCalls.set(call.id, false)
        }
        const content = textOf(message, "")
        if (showChat && visibleToPeer(message)) messages.push({ role: "user", content })
      }
    }
  }
  const order = requestOrder(history, callsAt)
  if (order === undefined) history.forEach(visit)
  else for (const index of order) visit(history[index] as RequestRow, index)
  return messages
}

const isImage = (part: ContentPart): part is ImagePart | ImageUrlPart =>
  part.type === "image" || part.type === "image_url"

// What a result keeps when its images leave. Its text parts become one text, joined before the final check so that
// redaction sees a secret split across parts. A file part stays after that text. A result of only images keeps a
// placeholder, so no tool message is empty.
const keptContent = (parts: ReadonlyArray<ContentPart>): string | Array<ContentPart> => {
  const text = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  const files = parts.filter((part) => part.type === "file")
  if (files.length > 0) return text === "" ? files : [{ type: "text", text }, ...files]
  return text === "" && someIndex(parts, isImage) ? "[image content]" : text
}

// An error envelope holds only text, so a file part in an error keeps the placeholder the wire gives it.
const liftResult = (content: ProviderToolResultContent | ErrorParts) => {
  if (Array.isArray(content)) return { content: keptContent(content), images: content.filter(isImage) }
  if (typeof content === "string" || !("parts" in content)) return { content, images: [] }
  const kept = keptContent(content.parts)
  const error =
    typeof kept === "string"
      ? kept
      : kept.map((part) => (part.type === "text" ? part.text : "[file content]")).join("\n")
  return { content: { type: "error" as const, error }, images: content.parts.filter(isImage) }
}

// Rule 29: after the last hook, the image parts of each run of tool results move into one user message after the run,
// each result's images after a label that names its call, in the order the results arrive. A run without images adds
// no message, and no tool message keeps an image part.
export const liftToolImages = (messages: ReadonlyArray<AssembledMessage>): ProviderMessage[] => {
  const lifted: ProviderMessage[] = []
  let images: Array<ContentPart> = []
  const endRun = () => {
    if (images.length > 0) lifted.push({ role: "user", content: images })
    images = []
  }
  for (const message of messages) {
    if (message.role !== "tool") {
      endRun()
      lifted.push(message)
      continue
    }
    const result = liftResult(message.content)
    if (result.images.length > 0)
      images.push({ type: "text", text: `[Images from tool call ${message.toolCallId} (${message.toolName})]` })
    images.push(...result.images)
    lifted.push({ ...message, content: result.content })
  }
  endRun()
  return lifted
}

const withoutReasoning = (message: ProviderMessage): ProviderMessage => {
  if (message.role !== "assistant") return message
  const { reasoning: _reasoning, reasoningDetails: _details, ...rest } = message
  return rest
}

const buildRequest = (
  turn: PromptSideValue,
  system: string,
  messages: ReadonlyArray<ProviderMessage>,
  signal: AbortSignal,
): ProviderRequest => {
  const prompt = turn.prompt.value
  const model = turn.model.value
  const tools = [...turn.tools.values()].map((tool) => tool.definition)
  const reasoning = prompt.reasoning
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
    const hasFilter = countHooks(hooks, "filter_messages") > 0
    const snapshotRows =
      !hasFilter && !view.includeChat && !view.includePastTools
        ? yield* history.since(view.turnStartSeq)
        : yield* history.read
    const rows = nested ? snapshotRows.rows : snapshotRows.rows.filter((row) => !row.message.depth)
    const total = "total" in snapshotRows ? snapshotRows.total : rows.length
    if (!hasFilter) return { rows, total }
    const snapshot = rows.map((row) => row.message)
    const filtered = yield* transformHooks(hooks, "filter_messages", [], snapshot, {
      copyInitial: (messages) => messages.map(copyMessage),
    })
    if (filtered === snapshot) return { rows, total }
    let byId: Map<string, (typeof rows)[number]> | undefined
    let retainedIds: Set<string> | undefined
    const retainedResults = new Set<number>()
    const mapped = filtered.map((message, index) => {
      let row = rows[index]
      if (row?.message.id !== message.id) {
        byId ??= new Map(rows.map((row) => [row.message.id, row]))
        const stored = byId.get(message.id)
        // A caller renamed in place keeps its sequence. A copy alongside the original is new.
        if (!stored && row && message.tool_calls != null && sameButId(row.message, message)) {
          retainedIds ??= new Set(filtered.map((entry) => entry.id))
          if (!retainedIds.has(row.message.id)) return row
        }
        row = stored
      }
      if (row && row.message.role !== message.role) {
        // Changing perspective cannot promote a stored peer call into an own-side call.
        const promoted = message.role === roleOf(view.side) && row.message.tool_calls != null
        return { message: promoted ? { ...message, tool_calls: null } : message, filtered: true }
      }
      if (row && message.role === "tool") {
        if (row.message.tool_call_id !== message.tool_call_id || retainedResults.has(row.seq))
          return { message, filtered: true }
        retainedResults.add(row.seq)
      }
      return row ? { message, seq: row.seq, callerSeq: row.callerSeq, filtered: true } : { message, filtered: true }
    })
    return { rows: mapped, total }
  },
  Effect.provideService(Scheduler.PreventSchedulerYield, true),
)

export const assembleRequest = Effect.fnUntraced(function* (
  { turn, view, write: { hooks, parent } }: SideScope,
  { history, secrets, run, record, observe, thread }: ThreadScope,
) {
  // Runtime section 4 orders the seven steps of an assembly.
  const rendered = yield* renderSystemPrompt(turn, secrets, yield* validatedArguments(turn.prompt, thread.arguments))
  yield* record("assemble", "interpolate the system prompt")
  const system = yield* transformHooks(hooks, "after_system_message", [], rendered)
  yield* record("assemble", `after_system_message, ${countHooks(hooks, "after_system_message")} hooks`)
  const { rows: historyRows, total } = yield* requestHistory(history, view, hooks, !!parent)
  yield* record("assemble", `snapshot, ${total} messages`)
  yield* record("assemble", `filter_messages, ${countHooks(hooks, "filter_messages")} hooks`)
  const transformed = toProviderMessages(historyRows, view)
  yield* record("assemble", `transform, ${transformed.length} provider messages`)
  const prefiltered =
    countHooks(hooks, "prefilter_llm_history") > 0
      ? (yield* transformHooks(hooks, "prefilter_llm_history", [], transformed.map(toLLMMessage))).map(fromLLMMessage)
      : transformed
  // Messages section 1.3: a prompt that sets reasoning.include to false sends no reasoning, whatever a hook
  // put back.
  const lifted = liftToolImages(prefiltered)
  const messages = view.includeReasoning ? lifted : lifted.map(withoutReasoning)
  yield* record("assemble", `prefilter_llm_history, ${countHooks(hooks, "prefilter_llm_history")} hooks`)
  const beforeRequest = run.stopAtBoundary()
  if (beforeRequest || run.turns.handoff) return undefined
  const request = buildRequest(turn, system, messages, run.signal)
  const defect = toolGroupDefect(request.messages)
  if (defect) return yield* new SetupError({ message: `Invalid model request: ${defect}` })
  if (secrets.values.size) request.messages = redactMessages(request.messages, redactor(secrets.values))
  yield* record("assemble", `dispatch, ${request.messages.length} messages, ${request.tools?.length ?? 0} tools`)
  // The observer gets its own messages, so that editing them cannot undo the redaction or the group check. The other
  // fields pass through as they are, because providerOptions may hold values that cannot be cloned.
  yield* observe({ type: "request", request: { ...request, messages: structuredClone(request.messages) } })
  return request
})
