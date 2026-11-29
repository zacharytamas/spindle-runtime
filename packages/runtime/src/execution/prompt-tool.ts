import type { AttachmentRef, Message, SubpromptConfig, ToolResult } from "@standardagents/spec"
import { Context, Duration, Effect, Predicate, Scope } from "effect"
import { providerFor, resolveConfig } from "../providers/config.ts"
import { parseJson } from "../store/json.ts"
import type { HistoryRow } from "../store/model.ts"
import { assembleRequest, promptScope, validatedArguments } from "./assemble.ts"
import { callModel, type ModelResponse } from "./call.ts"
import { Callback } from "./callback.ts"
import { instanceEnv, learnDefaults, learnVariable, registerVariables, type Secrets } from "./env.ts"
import type { History } from "./history.ts"
import { observeHooks, turnHooks } from "./hooks.ts"
import { commitMessage } from "./messages.ts"
import { mapStrings } from "./redact.ts"
import { argumentsOf, reasoningSource, responseCalls, responseMessage } from "./response.ts"
import type { ExecutionOptions, SideScope, ThreadScope } from "./step.ts"
import { makeThreadState } from "./thread-state.ts"
import { completeCall, hookCall, streamedHooks } from "./tool-lifecycle.ts"
import { makeToolScope } from "./tool-scope.ts"
import {
  failed,
  resultOf,
  runToolCall,
  scopeFor,
  storedResult,
  type ToolCall,
  type ToolContext,
  toolFailure,
} from "./tools.ts"
import {
  type AgentSides,
  type AutomatedSide,
  isFunctionTool,
  otherSide,
  type PromptSideValue,
  preparePrompt,
  roleOf,
  SetupError,
} from "./turn.ts"

export const MaxPromptDepth = Context.Reference<number>("spindle/MaxPromptDepth", { defaultValue: () => 8 })

// Sibling invocations may have the same caller, prompt, and depth. Only this
// invocation's writes enter its history. The store still receives every write.
function invocationHistory(
  outer: ThreadScope,
  turn: PromptSideValue,
  caller: HistoryRow,
  rows: readonly HistoryRow[],
  depth: number,
) {
  const durable = outer.durableHistory ?? outer.history
  const source = outer.history
  const inherited = new Set(
    turn.prompt.value.includeChat || turn.prompt.value.includePastTools
      ? rows
          .filter(
            (row) =>
              row.seq !== caller.seq && row.callerSeq !== caller.seq && (outer.durableHistory || !row.message.depth),
          )
          .map((row) => row.seq)
      : [],
  )
  const ownRows = new Set<number>()
  const read = Effect.map(durable.read, (snapshot) => ({
    ...snapshot,
    rows: snapshot.rows.filter((row) => inherited.has(row.seq) || ownRows.has(row.seq)),
  }))
  const history: History = {
    ...source,
    read,
    since: (seq) =>
      Effect.map(read, ({ rows }) => ({ rows: rows.filter((row) => row.seq >= seq), total: rows.length })),
    inserted: (row) => {
      if (row.message.depth === depth) ownRows.add(row.seq)
      source.inserted(row)
    },
  }
  return history
}

function attachmentRefs(value: unknown, rows: readonly HistoryRow[]): AttachmentRef[] {
  const paths = Array.isArray(value) ? value : [value]
  const known = rows.flatMap((row) => row.message.attachments ?? [])
  return paths
    .filter((p): p is string => typeof p === "string" && p.length > 0)
    .map(
      (path) =>
        known.find((ref) => ref.path === path) ?? {
          type: "file",
          id: path,
          path,
          name: path.split("/").at(-1) || path,
          mimeType: "application/octet-stream",
          size: 0,
        },
    )
}

const initMessage = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  entry: SubpromptConfig | undefined,
  input: Readonly<Record<string, unknown>>,
  rows: readonly HistoryRow[],
  scoped: boolean,
) {
  const content = entry?.initUserMessageProperty === undefined ? undefined : input[entry.initUserMessageProperty]
  const attachments =
    entry?.initAttachmentsProperty === undefined
      ? []
      : attachmentRefs(input[entry.initAttachmentsProperty], scoped ? rows : rows.filter((row) => !row.message.depth))
  if (typeof content !== "string" && !attachments.length) return
  const { message } = yield* commitMessage(
    side.write,
    {
      role: roleOf(otherSide(side.turn.side)),
      content: typeof content === "string" ? content : "",
      attachments: attachments.length ? attachments : null,
      status: "completed",
    },
    { fields: ["content", "attachments"] },
  )
  yield* thread.observe({ type: "message", message })
})

// Stored arguments sit two JSON escape layers deep, so they are decoded and redacted as the final check does.
const redactedCalls = (toolCalls: string, redact: (text: string) => string) => {
  const calls = parseJson(toolCalls)
  if (!Array.isArray(calls)) return toolCalls
  return JSON.stringify(
    calls.map((call: unknown) => {
      if (!Predicate.isObject(call) || !Predicate.isObject(call.function)) return call
      const text = call.function.arguments
      if (typeof text !== "string") return call
      const args = parseJson(text)
      const redacted = args === undefined ? redact(text) : JSON.stringify(mapStrings(args, redact, redact))
      return { ...call, function: { ...call.function, arguments: redacted } }
    }),
  )
}

function serialize(messages: readonly Message[], redact: (text: string) => string, entry?: SubpromptConfig) {
  const parts: string[] = []
  const includeCalls = entry?.includeToolCalls !== false
  const includeResult = { success: includeCalls, error: entry?.includeErrors !== false }
  const includeText = entry?.includeTextResponse !== false
  for (const message of messages) {
    if (message.role === "tool") {
      if (!includeResult[message.tool_status ?? "success"]) continue
      const { attachments, error_code, error_data } = resultOf(message)
      parts.push(message.content ?? "")
      if (attachments || error_code || error_data) parts.push(JSON.stringify({ attachments, error_code, error_data }))
      continue
    }
    if (includeText && message.content && message.prompt) parts.push(message.content)
    if (includeCalls && message.tool_calls) parts.push(redactedCalls(message.tool_calls, redact))
  }
  return redact(parts.join("\n"))
}

const runNestedSteps = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  entry: SubpromptConfig | undefined,
  initialize: ReturnType<typeof initMessage> | undefined,
) {
  while (!thread.run.stopAtBoundary()) {
    thread.counter.step++
    const step = yield* promptStep(side, thread, options, initialize)
    initialize = undefined
    if (step === "max_total_steps") return toolFailure("Execution reached its shared step limit")
    if (!step?.calls.length) break
  }
  if (thread.run.stopAtBoundary() || thread.run.signal.aborted)
    return toolFailure(thread.redact(`Prompt tool ${side.turn.prompt.qualifiedName} was stopped before it finished.`))
  const { rows } = yield* thread.history.since(thread.executionStartSeq)
  const messages = rows
    .filter((row) => row.message.parent_id === thread.delivery.parent?.parent_id)
    .map((row) => row.message)
  return {
    originalStatus: "success" as const,
    result: { status: "success" as const, result: serialize(messages, thread.redact, entry) },
  }
})

export function promptRunner(
  outer: ThreadScope,
  owner: AutomatedSide,
  options: ExecutionOptions,
  path: readonly string[],
  scope: Scope.Scope,
): NonNullable<ToolContext["runPrompt"]> {
  return (prompt, entry, args, caller, inherited) =>
    Effect.gen(function* () {
      const depth = (caller.depth ?? 0) + 1
      const limit = yield* MaxPromptDepth
      if (depth > limit) return toolFailure(`Prompt depth ${depth} exceeds the limit of ${limit}`)
      const callback = new Callback(inherited)
      const work = Effect.gen(function* () {
        const turn = yield* preparePrompt(owner.agent, owner.side, { prompt: prompt.qualifiedName }, prompt, entry?.env)
        const secrets = promptSecrets(turn, outer.secrets)
        yield* learnPromptSecrets([turn], secrets, owner.agent)
        const parsed = yield* validatedArguments(prompt, args)
        const { rows } = yield* outer.history.read
        const parentRow = rows.find((row) => row.message.id === caller.id)
        if (!parentRow) return toolFailure("The prompt tool caller is no longer stored")
        const history = invocationHistory(outer, turn, parentRow, rows, depth)
        const parent = { parent_id: caller.id, depth }
        const thread: ThreadScope = {
          ...outer,
          durableHistory: outer.durableHistory ?? outer.history,
          promptCallback: callback,
          thread: { ...outer.thread, arguments: args },
          secrets,
          history,
          promptPath: path,
          deadlineNanos: callback.deadlineNanos,
          executionStartSeq: (rows.at(-1)?.seq ?? parentRow.seq) + 1,
          delivery: { ...outer.delivery, history, secrets, parent },
        }
        const side = yield* prepareSide(thread, turn, options)
        const initialize = initMessage(side, thread, entry, parsed ?? args, rows, !!outer.durableHistory)
        return yield* runNestedSteps(side, thread, options, entry, initialize)
      }).pipe(Scope.provide(scope))
      return yield* callback
        .within(
          work.pipe(
            Effect.catchTag(["SetupError", "ProviderFailure", "ResponseRejected"], (error) =>
              Effect.succeed(toolFailure(outer.redact(error.message))),
            ),
            Effect.tapError((error) => Effect.sync(() => outer.run.failPrompt(error))),
          ),
          options.toolTimeout?.(prompt.qualifiedName) ?? Duration.infinity,
          () => new SetupError({ message: `Prompt tool ${prompt.qualifiedName} timed out` }),
        )
        .pipe(
          Effect.catchTag("SetupError", (e) => Effect.succeed(toolFailure(outer.redact(e.message)))),
          Effect.ensuring(Effect.sync(() => callback.expire())),
        )
    })
}

// Before the first request, and before spindle run prints a line, the execution learns every secret value that the
// turn can resolve: the provider config's, each value of a name marked secret, and the instance value of each
// variable that the prompt or one of its tools declares.
export const promptSecrets = (turn: PromptSideValue, shared: Secrets): Secrets => {
  const local = { ...shared, declaredText: new Set<string>() }
  registerVariables(local, turn.prompt.value.variables ?? [])
  for (const { tool } of turn.tools.values()) {
    if (isFunctionTool(tool)) registerVariables(local, tool.value.variables ?? [])
  }
  return local
}

const secretScopes = (turn: PromptSideValue, shared: Secrets) => {
  const local = promptSecrets(turn, shared)
  return [
    { secrets: local, scope: promptScope(turn), variables: turn.prompt.value.variables ?? [] },
    ...[...turn.tools.values()].map(({ tool, entry }) => {
      const variables = tool.value.variables ?? []
      if (isFunctionTool(tool)) return { secrets: local, scope: scopeFor(turn, entry), variables }
      const child = { ...shared, declaredText: new Set<string>() }
      registerVariables(child, variables)
      return {
        secrets: child,
        scope: { agent: turn.agent.value.env, toolEntry: entry?.env, prompt: tool.value.env },
        variables,
      }
    }),
  ]
}

const readable = <A, E>(read: Effect.Effect<A | undefined, E>) => Effect.orElseSucceed(read, () => undefined)

export const learnPromptSecrets = Effect.fnUntraced(function* (
  prompts: readonly PromptSideValue[],
  secrets: Secrets,
  agent: AgentSides["agent"],
) {
  const scopes = prompts.flatMap((turn) => secretScopes(turn, secrets))
  for (const turn of prompts) yield* resolveConfig(turn.model, secrets, (name: string) => readable(instanceEnv(name)))
  if (!prompts.length) learnDefaults(secrets, { agent: agent.value.env, toolEntry: undefined, prompt: undefined })
  for (const { secrets: local, variables, scope } of scopes) {
    learnDefaults(local, scope)
    const names = new Set([...secrets.names, ...variables.map((variable) => variable.name)])
    for (const name of names) yield* learnVariable(scope, name, local)
  }
})

export const prepareSide = Effect.fnUntraced(function* (
  thread: ThreadScope,
  turn: PromptSideValue,
  options: ExecutionOptions,
) {
  const { run, history, secrets } = thread
  const parent = thread.delivery.parent
  const path = [...(thread.promptPath ?? []), turn.prompt.qualifiedName]
  const { hooks, toolContext } = yield* makeToolScope(
    thread,
    turn,
    yield* turnHooks(turn),
    options,
    {
      runPrompt: promptRunner(thread, turn, options, path, yield* Effect.scope),
      deadlineNanos: thread.deadlineNanos,
      promptPath: path,
    },
    parent,
  )
  const write = { ...thread.delivery, hooks }
  const promptState = makeThreadState({
    ...thread,
    execution: { run, history, toolContext, parent, durableHistory: thread.durableHistory },
    hooks,
    scope: promptScope(turn),
    from: turn.prompt,
  })
  const configured =
    options.provider === undefined
      ? yield* providerFor(turn.model, promptState, secrets)
      : { lifetime: "shared" as const, provider: options.provider }
  const provider = configured.lifetime === "shared" ? Effect.succeed(configured.provider) : configured.build
  const scope = {
    turn,
    write,
    toolContext,
    provider,
    view: historyView(turn, thread.executionStartSeq),
    streamed: streamedHooks(hooks, turn),
  } satisfies SideScope
  return scope
})

function historyView(turn: PromptSideValue, turnStartSeq: number) {
  const source = reasoningSource(turn)
  const acceptsDetails = (message: Message) => {
    const stored = message.metadata?.reasoning_source as Partial<typeof source> | null | undefined
    return stored?.definition === source.definition && stored?.model === source.model
  }
  const prompt = turn.prompt.value
  return {
    side: turn.side,
    turnStartSeq,
    includeChat: prompt.includeChat === true,
    includePastTools: prompt.includePastTools === true,
    includeReasoning: prompt.reasoning?.include !== false,
    acceptsDetails,
  }
}

// Each accepted response owns its call group, even when concurrent prompt invocations
// share the same parent message, depth, and provider call IDs. The first pending call
// may already have invoked some of its tool_call_done hooks, and those never run twice.
const closeTimedOutCalls = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  seq: number,
  pending: readonly ToolCall[],
  invoked: number,
) {
  const { rows } = yield* (thread.durableHistory ?? thread.history).read
  for (const [index, call] of pending.entries()) {
    const stored = rows.find((row) => row.callerSeq === seq && row.message.tool_call_id === call.id)
    let message = stored?.message
    if (!message) {
      const result = failed(
        thread.redact(`Prompt tool ${side.turn.prompt.qualifiedName} timed out before this call's result was stored.`),
      )
      const inserted = yield* commitMessage({ ...side.write, callerSeq: seq }, storedResult(side.turn, call, result))
      message = inserted.message
      yield* thread.observe({ type: "message", message })
    }
    yield* observeHooks(side.write.hooks, "tool_call_done", [hookCall(call, argumentsOf(call)), resultOf(message)], {
      cleanup: true,
      skip: index === 0 ? invoked : 0,
    })
  }
})

const storeResponse = Effect.fnUntraced(function* (side: SideScope, thread: ThreadScope, response: ModelResponse) {
  const calls = responseCalls(response)
  let completed = 0
  let invoked = 0
  let callerSeq: number | undefined
  const work = Effect.gen(function* () {
    const { toolContext, turn, write } = side
    const { run, record, observe } = thread
    const { message: assistant, seq } = yield* commitMessage(write, responseMessage(turn, response, calls), {
      onStored:
        thread.promptCallback && calls.length
          ? (seq) => {
              callerSeq = seq
            }
          : undefined,
    })
    yield* record("persist-response", `${assistant.id}, ${calls.length} tool calls`)
    yield* observe({ type: "message", message: assistant })
    if (calls.length === 0) {
      yield* record("tools", "none")
      yield* record("persist-results", "none")
    }
    const results: Array<ToolResult> = []
    for (const call of calls) {
      // A call after a stop request never runs. It still gets a result, so that the next request is valid.
      const skipped = run.stopAtBoundary()
      yield* record("tools", `${call.name} ${call.id}${skipped ? " not run" : ""}`)
      results.push(
        yield* completeCall(
          side,
          thread,
          seq,
          call,
          runToolCall({ ...toolContext, callerMessage: assistant }, call),
          () => {
            invoked++
          },
        ),
      )
      completed++
      invoked = 0
    }
    return { calls, results }
  })
  return yield* work.pipe(
    Effect.onInterrupt(() =>
      callerSeq !== undefined && completed < calls.length && thread.promptCallback?.pastDeadline
        ? closeTimedOutCalls(side, thread, callerSeq, calls.slice(completed), invoked).pipe(
            Effect.tapError((error) => Effect.sync(() => thread.run.failPrompt(error))),
          )
        : Effect.void,
    ),
  )
})

export const promptStep = Effect.fnUntraced(function* (
  side: SideScope,
  thread: ThreadScope,
  options: ExecutionOptions,
  initialize?: ReturnType<typeof initMessage>,
) {
  const { turn, provider, streamed } = side
  const { run, counter, record } = thread
  // Concurrent direct calls share slots with the outer loop. A rejected request
  // releases its reservation, and an accepted response counts before its tools run.
  if (run.steps + counter.inFlight >= (options.stepCap ?? 1000)) return "max_total_steps" as const
  counter.inFlight++
  const response = yield* Effect.gen(function* () {
    if (initialize) yield* initialize
    if (thread.promptCallback?.pastDeadline) return undefined
    const request = yield* assembleRequest(side, thread)
    if (!request) return undefined
    const completed = yield* callModel(
      {
        provider,
        retries: options.retries ?? 2,
        calls: thread.modelCalls,
        pending: thread.pending,
        scope: side.toolContext.scope,
        step: counter.step,
        stopped: () => run.stopAtBoundary() !== undefined || thread.promptCallback?.pastDeadline === true,
        waitForStop: run.waitForStop,
        record: (detail: string) => record("call", detail),
        toolChoice: turn.prompt.value.toolChoice,
        ...(streamed && { streamed }),
      },
      request,
    )
    if (completed) run.recordStep(turn.side)
    return completed
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        counter.inFlight--
      }),
    ),
  )
  if (!response) return undefined
  return { response, ...(yield* storeResponse(side, thread, response)) }
})
